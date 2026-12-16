/**
 * A store's Shopify tokens: reading the access token, refreshing it, and marking the store
 * broken when Shopify stops accepting the refresh token.
 *
 * Access tokens last about an hour and refresh tokens rotate: each refresh retires the old
 * pair. So a refresh always runs inside a transaction that holds `select … for update` on the
 * installation row, and the new pair is stored in the same statement. Two tasks working on one
 * store never refresh twice: the second waits for the lock and finds the new token.
 *
 * Tokens are never logged and never put in an error: the sweep logs an error's name and the
 * shop domain only.
 */
import { and, eq, lt, ne } from "drizzle-orm";
import { sanitizeError } from "@/lib/ai/providers";
import { safeFetch, type FetchLike } from "@/lib/crawl/safe-fetch";
import { decryptSecret, encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations } from "@/lib/db/schema";
import { markConnectionError } from "./connections";
import { connectionStoppedMessage, notConnectedItemMessage, SHOPIFY_RECONNECT_MESSAGE } from "./platform-copy";
import { shopifyClient, ShopifyError, type ShopifyClient } from "./shopify-client";
import { isShopDomain, refreshShopifyTokens, shopifyApp } from "./shopify-oauth";
import { liveShopifyLink } from "./shopify-links";
import { ConnectorError } from "./types";

export const REFRESH_MARGIN_MS = 5 * 60_000;
export const KEEPALIVE_WINDOW_MS = 30 * 24 * 60 * 60_000;

const MAX_ERROR_LENGTH = 300;
const BAD_SHOP_MESSAGE = "HUI won't send a request to that store address.";
/**
 * HUI's own side is broken (app credentials missing, or a stored token HUI can't decrypt because
 * of its encryption key): nothing about the store is wrong, so it is left as it is and the
 * caller may try again.
 */
const HUI_SIDE_MESSAGE = "HUI can't reach Shopify right now.";

type Installation = typeof shopifyInstallations.$inferSelect;

/**
 * The stored secret; null when the row holds none. A blob that is there but won't decrypt is
 * HUI's key problem, not Shopify's answer: transient, and never a reason to mark the store. It is
 * logged (the error's name and the shop only) so a store stuck on a bad blob is visible.
 */
function open(enc: string | null, context: string, shopDomain: string): string | null {
  if (!enc) return null;
  try {
    return decryptSecret(enc, context);
  } catch (err) {
    console.error(`shopify token decrypt failed: ${err instanceof Error ? err.name : "unknown error"} ${shopDomain}`);
    throw new ConnectorError(HUI_SIDE_MESSAGE, { transient: true });
  }
}

/** For scrubbing only: a secret that can't be read has nothing to scrub against. */
function openForScrub(enc: string | null, context: string): string | null {
  try {
    return enc ? decryptSecret(enc, context) : null;
  } catch {
    return null;
  }
}

const expiring = (row: Installation, now: Date) =>
  !row.tokenExpiresAt || row.tokenExpiresAt.getTime() - now.getTime() <= REFRESH_MARGIN_MS;

const reconnect = () => new ConnectorError(SHOPIFY_RECONNECT_MESSAGE, { authFailed: true });

/** The installation is not active (uninstalled or marked broken): the not-connected copy, nothing sent. */
class InstallationInactive extends ConnectorError {
  constructor() {
    super(notConnectedItemMessage("shopify"));
  }
}

/** A refresh that Shopify (or the stored row) rejected, with the refresh token it was tried with. */
class RefreshRejected {
  constructor(
    readonly error: ConnectorError,
    readonly refreshEnc: string | null,
  ) {}
}

/**
 * One transaction holding the installation row's lock. Returns the stored access token unless
 * `mustRefresh` says otherwise or it has under five minutes left; then it refreshes and stores
 * the rotated pair. Throws `RefreshRejected` only when the store has to be reconnected: it has
 * no refresh token, the refresh token's own time is up, or Shopify rejected it.
 */
async function tokenUnderLock(
  db: Db,
  shopDomain: string,
  mustRefresh: (row: Installation, access: string | null) => boolean,
  fetch: FetchLike,
  now: Date,
): Promise<{ token: string; refreshed: boolean }> {
  if (!isShopDomain(shopDomain)) throw new ConnectorError(BAD_SHOP_MESSAGE);
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(shopifyInstallations)
      .where(eq(shopifyInstallations.shopDomain, shopDomain))
      .for("update");
    if (!row || row.status !== "active") throw new InstallationInactive();

    const access = open(row.accessEnc, SECRET_CONTEXT.shopifyAccessToken(shopDomain), shopDomain);
    if (access !== null && !expiring(row, now) && !mustRefresh(row, access)) return { token: access, refreshed: false };

    const app = shopifyApp();
    if (!app) throw new ConnectorError(HUI_SIDE_MESSAGE, { transient: true });
    const refresh = open(row.refreshEnc, SECRET_CONTEXT.shopifyRefreshToken(shopDomain), shopDomain);
    // No refresh token (with no recorded expiry: a legacy non-expiring token) is treated as
    // broken: the callback always sends `expiring=1`, so HUI never stores one.
    if (refresh === null || (row.refreshExpiresAt && row.refreshExpiresAt.getTime() <= now.getTime())) {
      throw new RefreshRejected(reconnect(), row.refreshEnc);
    }

    let tokens: Awaited<ReturnType<typeof refreshShopifyTokens>>;
    try {
      tokens = await refreshShopifyTokens(shopDomain, refresh, app, fetch, now);
    } catch (err) {
      if (err instanceof ConnectorError && err.authFailed) throw new RefreshRejected(err, row.refreshEnc);
      throw err;
    }
    // Both tokens in one statement: the old refresh token is dead the moment Shopify answered.
    await tx
      .update(shopifyInstallations)
      .set({
        accessEnc: encryptSecret(tokens.accessToken, SECRET_CONTEXT.shopifyAccessToken(shopDomain)),
        refreshEnc: encryptSecret(tokens.refreshToken, SECRET_CONTEXT.shopifyRefreshToken(shopDomain)),
        tokenExpiresAt: tokens.accessExpiresAt,
        refreshExpiresAt: tokens.refreshExpiresAt,
        ...(tokens.scope ? { scopes: tokens.scope } : {}),
        lastError: null,
        updatedAt: new Date(),
      })
      .where(eq(shopifyInstallations.shopDomain, shopDomain));
    return { token: tokens.accessToken, refreshed: true };
  });
}

async function withRejection<T>(db: Db, shopDomain: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof RefreshRejected)) throw err;
    // After the transaction (its lock is released), and only if the row still holds the refresh
    // token that was rejected: a reinstall in between has a new pair that works.
    await markError(db, shopDomain, SHOPIFY_RECONNECT_MESSAGE, { refreshEnc: err.refreshEnc });
    throw err.error;
  }
}

/**
 * The store's access token, refreshed first when it has under five minutes left.
 *
 * `rejected` is the token Shopify just answered 401 to: it is refreshed only if it is still the
 * stored one. When another caller refreshed in the meantime, the stored token is returned and
 * no request is made.
 *
 * Throws `ConnectorError`: the not-connected copy (not transient) when the store has no active
 * installation; `authFailed` when Shopify rejects the refresh token, after the installation and
 * its site's connection are marked broken (so it is not tried again); transient when Shopify
 * couldn't be reached, with the row untouched.
 */
export async function getShopifyAccessToken(
  db: Db,
  shopDomain: string,
  opts: { rejected?: string; fetch?: FetchLike; now?: Date } = {},
): Promise<string> {
  const { rejected } = opts;
  const now = opts.now ?? new Date();
  if (!isShopDomain(shopDomain)) throw new ConnectorError(BAD_SHOP_MESSAGE);
  if (rejected === undefined) {
    // The usual case, without a transaction or a lock: the token is good for a while yet.
    // Anything else (near expiry, nothing readable) is decided again under the lock.
    const [row] = await db.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, shopDomain));
    if (!row || row.status !== "active") throw new ConnectorError(notConnectedItemMessage("shopify"));
    if (!expiring(row, now)) {
      const access = open(row.accessEnc, SECRET_CONTEXT.shopifyAccessToken(shopDomain), shopDomain);
      if (access !== null) return access;
    }
  }
  const { token } = await withRejection(db, shopDomain, () =>
    tokenUnderLock(db, shopDomain, (_row, access) => rejected !== undefined && access === rejected, opts.fetch ?? safeFetch, now),
  );
  return token;
}

async function markError(
  db: Db,
  shopDomain: string,
  message: string,
  only?: { refreshEnc: string | null },
): Promise<void> {
  const [row] = await db.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, shopDomain));
  if (!row || row.status === "uninstalled") return;
  if (only && row.refreshEnc !== only.refreshEnc) return;
  const secrets = [
    openForScrub(row.accessEnc, SECRET_CONTEXT.shopifyAccessToken(shopDomain)),
    openForScrub(row.refreshEnc, SECRET_CONTEXT.shopifyRefreshToken(shopDomain)),
  ].filter((s): s is string => s !== null);
  const lastError =
    sanitizeError(message, secrets).replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_LENGTH) || connectionStoppedMessage("shopify");
  const marked = await db
    .update(shopifyInstallations)
    .set({ status: "error", lastError, updatedAt: new Date() })
    .where(
      and(
        eq(shopifyInstallations.shopDomain, shopDomain),
        ne(shopifyInstallations.status, "uninstalled"),
        // Still the row that was read: not a reinstall that landed in between.
        row.refreshEnc === null ? undefined : eq(shopifyInstallations.refreshEnc, row.refreshEnc),
      ),
    )
    .returning({ shopDomain: shopifyInstallations.shopDomain });
  if (marked.length === 0) return;
  const linked = await db
    .select({ siteId: connections.siteId })
    .from(connections)
    .where(and(eq(connections.shopDomain, shopDomain), liveShopifyLink()));
  // `markConnectionError` scrubs the message of the store's tokens itself.
  for (const { siteId } of linked) await markConnectionError(db, siteId, lastError);
}

/**
 * Marks a store's installation broken (`status: "error"`, `lastError`) and, through
 * `markConnectionError`, the connection of the site linked to it, if any. The message is
 * scrubbed of both tokens first. An uninstalled store is left as it is.
 */
export async function markInstallationError(db: Db, shopDomain: string, message: string): Promise<void> {
  await markError(db, shopDomain, message);
}

/**
 * A refresh token lasts 90 days and only a refresh renews it, so a store nobody touches for
 * three months would have to be reconnected. This refreshes every active installation (linked
 * to a site or not) whose refresh token ends within 30 days. Failures are counted and logged by
 * error name and shop only; a rejected refresh marks that store broken as usual. A store that
 * stopped being active after the list was read (uninstalled, marked broken) is skipped: neither
 * refreshed nor failed.
 */
export async function keepShopifyTokensFresh(
  db: Db,
  now: Date,
  fetch: FetchLike = safeFetch,
): Promise<{ refreshed: number; failed: number }> {
  const deadline = new Date(now.getTime() + KEEPALIVE_WINDOW_MS);
  const due = await db
    .select({ shopDomain: shopifyInstallations.shopDomain })
    .from(shopifyInstallations)
    .where(and(eq(shopifyInstallations.status, "active"), lt(shopifyInstallations.refreshExpiresAt, deadline)));
  let refreshed = 0;
  let failed = 0;
  for (const { shopDomain } of due) {
    try {
      const result = await withRejection(db, shopDomain, () =>
        tokenUnderLock(
          db,
          shopDomain,
          // Checked again under the lock: another caller may have refreshed since the list was read.
          (row) => row.refreshExpiresAt !== null && row.refreshExpiresAt.getTime() < deadline.getTime(),
          fetch,
          now,
        ),
      );
      if (result.refreshed) refreshed += 1;
    } catch (err) {
      if (err instanceof InstallationInactive) continue;
      failed += 1;
      console.error(`shopify keepalive: ${err instanceof Error ? err.name : "unknown error"} for ${shopDomain}`);
    }
  }
  return { refreshed, failed };
}

/**
 * The Admin API client HUI uses for an installed store: tokens from the token store (refreshed
 * when due, or after a 401). When Shopify still answers 401 to a token it has just issued, the
 * store can only be reconnected, so the installation (and its site's connection) is marked
 * broken before the error goes on.
 */
export function shopifyStoreClient(
  db: Db,
  shopDomain: string,
  opts: { fetch?: FetchLike; now?: Date; sleep?: (ms: number) => Promise<void> } = {},
): ShopifyClient {
  const { fetch } = opts;
  const client = shopifyClient({
    shopDomain,
    getToken: (o) => getShopifyAccessToken(db, shopDomain, { ...o, fetch, now: opts.now }),
    fetch,
    sleep: opts.sleep,
  });
  return {
    shopDomain: client.shopDomain,
    async query<T>(document: string, variables?: Record<string, unknown>): Promise<T> {
      try {
        return await client.query<T>(document, variables);
      } catch (err) {
        if (err instanceof ShopifyError && err.status === 401 && err.authFailed) {
          await markInstallationError(db, shopDomain, SHOPIFY_RECONNECT_MESSAGE);
        }
        throw err;
      }
    },
  };
}
