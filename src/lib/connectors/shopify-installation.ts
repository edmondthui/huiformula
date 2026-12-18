/**
 * A store's installation of the HUI app, and the link between a store and one HUI site.
 *
 * The installation (one row per store, holding the tokens) exists from the moment the merchant
 * installs the app in Shopify, before any HUI account or site is involved. Linking it to a site
 * is a separate step taken by a signed-in owner holding a store pass (Task 8 checks the pass;
 * this module checks everything about the store and the site).
 *
 * Rules kept here:
 * - a store is linked to at most one live site (`connections_shop_uq`), and a site holds at most
 *   one connection: a live WordPress connection must be disconnected first;
 * - the site's domain must be the store's primary domain or its myshopify address;
 * - removing the app wipes both tokens and disconnects the site; installing it again does not
 *   put that link back by itself (someone could have taken over the store in between), so the
 *   site stays disconnected until an owner with a fresh store pass links it again;
 * - disconnecting never touches the store's content, and leaves the installation as it is.
 *
 * Errors kept or returned pass `sanitizeError` with both tokens; logs carry an error's name
 * and the shop only.
 */
import { and, eq, sql } from "drizzle-orm";
import { sanitizeError } from "@/lib/ai/providers";
import { afterShopifyLinkChange, type StartAudit } from "@/lib/billing/shopify-billing";
import { enforceSiteLimit } from "@/lib/billing/site-limit";
import { clearRemaindersForLink, grantRemainder, remainderFromStored, rolledCycleEnd } from "@/lib/billing/shopify-remainder";
import { safeFetch, type FetchLike } from "@/lib/crawl/safe-fetch";
import { asciiHostName } from "@/lib/crawl/url";
import { decryptSecret, encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { connections, shopifyCreatedCharges, shopifyInstallations, sites } from "@/lib/db/schema";
import { keepAllowedAutoTypes } from "./connections";
import { shopifyCapabilities } from "./shopify";
import { shopifyClient } from "./shopify-client";
import { liveShopifyLink } from "./shopify-links";
import { missingScopes, normalizeShop, parseScopes, refreshShopifyTokens, shopifyApp, type ShopifyTokens } from "./shopify-oauth";
import { shopifyStoreClient } from "./shopify-tokens";
import { ConnectorError } from "./types";

export const wrongStoreMessage = (domain: string) => `That store isn't this site. Choose the site for ${domain}.`;
export const STORE_TAKEN_MESSAGE = "This store is already connected to another HUI account.";
export const STORE_LINKED_ELSEWHERE_MESSAGE = "This store is already connected to another of your sites. Disconnect it there first.";
export const scopesMissingMessage =
  "Shopify didn't give HUI every permission it asked for. Remove HUI in your Shopify admin and install it again.";
export const UNINSTALLED_MESSAGE = "HUI was removed from this Shopify store.";
export const WORDPRESS_FIRST_MESSAGE = "Disconnect WordPress first.";

const BAD_SHOP_MESSAGE = "That isn't a Shopify store address.";
const OTHER_SHOP_MESSAGE = "Shopify answered for a different store. Open HUI from your Shopify admin again.";
const UNREADABLE_SHOP_MESSAGE = "HUI couldn't read this store from Shopify. Try again in a minute.";
const NOT_INSTALLED_MESSAGE = "HUI isn't installed in this Shopify store. Open HUI from your Shopify admin.";
const SITE_NOT_FOUND_MESSAGE = "Site not found.";

/** How many Shopify connections the daily sweep re-checks per run, least recently checked first. */
export const SHOPIFY_RECHECK_LIMIT = 200;

export type ShopifyResult<T = object> = ({ ok: true } & T) | { ok: false; error: string };

export interface LinkOptions {
  store: { shopDomain: string; name: string | null; primaryHost: string | null; installedAt: Date };
  /** This account's site the store is linked to now; null when none. */
  linkedSiteId: string | null;
  takenByAnotherAccount: boolean;
  matchingSites: { id: string; domain: string }[];
  /** The domain to add a site for, when no site of the account matches. */
  newSiteDomain: string | null;
}

const SHOP_IDENTITY = `query HuiShopIdentity {
  shop { id name myshopifyDomain primaryDomain { host } }
}`;
const SHOP_CHECK = `query HuiShopCheck {
  shop { id }
}`;
const SHOP_REFRESH = `query HuiShopRefresh {
  shop { name primaryDomain { host } }
}`;

/** Same rule as `normalizeWpUrl`: lowercase, no trailing dot, no leading `www.`. */
const bare = (host: string) => host.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
/** A plain host name in its ASCII form (an internationalised domain as its `xn--` name); else null. */
const hostOf = (v: unknown): string | null => {
  const s = str(v);
  return s ? asciiHostName(s) : null;
};

type Installation = typeof shopifyInstallations.$inferSelect;

async function getInstallationRow(db: Db, shop: string): Promise<Installation | undefined> {
  const [row] = await db.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, shop));
  return row;
}

const storeHosts = (install: Installation): Set<string> => {
  const hosts = new Set([bare(install.shopDomain)]);
  if (install.shopPrimaryHost) hosts.add(bare(install.shopPrimaryHost));
  return hosts;
};

/**
 * Stores a new grant. Refused (nothing stored) when Shopify didn't grant every scope HUI asked
 * for, when the store can't be read with the new token, or when it says it is another shop.
 * A connection broken only by a rejected token (`error`, the app never removed) works again;
 * a connection disconnected by an uninstall stays disconnected (see the module comment).
 */
export async function saveInstallation(
  db: Db,
  input: { shop: string; tokens: ShopifyTokens; appId: string },
  fetch: FetchLike = safeFetch,
  now: Date = new Date(),
): Promise<ShopifyResult<{ installedAt: Date }>> {
  const shop = normalizeShop(input.shop);
  if (!shop) return { ok: false, error: BAD_SHOP_MESSAGE };
  const { tokens } = input;
  if (missingScopes(tokens.scopes).length > 0) return { ok: false, error: scopesMissingMessage };
  const secrets = [tokens.accessToken, tokens.refreshToken];

  let identity: { gid: string; name: string | null; primaryHost: string | null };
  try {
    // Built on the new token itself: nothing is stored until the store has answered.
    const client = shopifyClient({
      shopDomain: shop,
      getToken: async (o) => {
        if (o?.rejected !== undefined) throw new ConnectorError(UNREADABLE_SHOP_MESSAGE, { authFailed: true });
        return tokens.accessToken;
      },
      fetch,
    });
    const data = await client.query<{ shop?: unknown }>(SHOP_IDENTITY);
    const s = isRecord(data.shop) ? data.shop : null;
    const gid = str(s?.id);
    const domain = str(s?.myshopifyDomain)?.toLowerCase() ?? null;
    if (!s || !gid) return { ok: false, error: UNREADABLE_SHOP_MESSAGE };
    if (domain !== shop) return { ok: false, error: OTHER_SHOP_MESSAGE };
    identity = { gid, name: str(s.name), primaryHost: hostOf(isRecord(s.primaryDomain) ? s.primaryDomain.host : null) };
  } catch (err) {
    const message = err instanceof ConnectorError && !err.authFailed ? err.message : UNREADABLE_SHOP_MESSAGE;
    console.error(`shopify install: ${err instanceof Error ? err.name : "unknown error"} for ${shop}`);
    return { ok: false, error: sanitizeError(message, secrets) };
  }

  const previous = await getInstallationRow(db, shop);
  const values = {
    status: "active" as const,
    appId: input.appId,
    scopes: tokens.scope,
    accessEnc: encryptSecret(tokens.accessToken, SECRET_CONTEXT.shopifyAccessToken(shop)),
    refreshEnc: encryptSecret(tokens.refreshToken, SECRET_CONTEXT.shopifyRefreshToken(shop)),
    tokenExpiresAt: tokens.accessExpiresAt,
    refreshExpiresAt: tokens.refreshExpiresAt,
    shopGid: identity.gid,
    shopName: identity.name,
    shopPrimaryHost: identity.primaryHost,
    installedAt: now,
    uninstalledAt: null,
    lastError: null,
    // A new grant (a reinstall, maybe after a lost uninstall webhook) keeps the last plan answer
    // until the next check, but clears when it was checked and attempted, so that check goes out
    // at once. A new installation starts unpaid (the column default).
    billingCheckedAt: null,
    billingAttemptedAt: null,
    updatedAt: new Date(),
  };
  await db
    .insert(shopifyInstallations)
    .values({ shopDomain: shop, ...values })
    .onConflictDoUpdate({ target: shopifyInstallations.shopDomain, set: values });

  if (previous && previous.status !== "uninstalled") await healBrokenLinks(db, shop, tokens.scopes, now);
  return { ok: true, installedAt: now };
}

/**
 * Puts the store's links that are in `error` back to `active` (capabilities from `scopes`, error
 * cleared); a `disconnected` link is never touched. Only for a caller that has just seen the
 * store's token work (a new grant, or `installationWorks`), for an installation that was never
 * uninstalled: a link broken by a rejected token works again once the token does.
 */
async function healBrokenLinks(db: Db, shop: string, scopes: string[], now: Date): Promise<void> {
  const broken = await db
    .update(connections)
    .set({ status: "active", capabilities: shopifyCapabilities(scopes), lastError: null, lastCheckedAt: now })
    .where(and(eq(connections.platform, "shopify"), eq(connections.shopDomain, shop), eq(connections.status, "error")))
    .returning({ siteId: connections.siteId });
  for (const { siteId } of broken) await keepAllowedAutoTypes(db, siteId);
}

/** What the link page offers a signed-in account for this store; null without an active installation. */
export async function linkOptions(db: Db, accountId: string, shop: string): Promise<LinkOptions | null> {
  const domain = normalizeShop(shop);
  if (!domain) return null;
  const install = await getInstallationRow(db, domain);
  if (!install || install.status !== "active") return null;

  const [live] = await db
    .select({ siteId: connections.siteId, accountId: sites.accountId })
    .from(connections)
    .innerJoin(sites, eq(sites.id, connections.siteId))
    .where(and(eq(connections.shopDomain, domain), liveShopifyLink()));

  const hosts = storeHosts(install);
  const own = await db.select({ id: sites.id, domain: sites.domain }).from(sites).where(eq(sites.accountId, accountId));
  const matchingSites = own.filter((s) => hosts.has(bare(s.domain)));

  return {
    store: { shopDomain: domain, name: install.shopName, primaryHost: install.shopPrimaryHost, installedAt: install.installedAt },
    linkedSiteId: live && live.accountId === accountId ? live.siteId : null,
    takenByAnotherAccount: live !== undefined && live.accountId !== accountId,
    matchingSites,
    newSiteDomain: matchingSites.length === 0 ? (install.shopPrimaryHost ?? domain) : null,
  };
}

/** Why the store can't be linked to `siteId` because of who already holds it; null when nobody else does. */
async function heldElsewhere(db: Db, shop: string, siteId: string, accountId: string): Promise<string | null> {
  const [live] = await db
    .select({ siteId: connections.siteId, accountId: sites.accountId })
    .from(connections)
    .innerJoin(sites, eq(sites.id, connections.siteId))
    .where(and(eq(connections.shopDomain, shop), liveShopifyLink()));
  if (!live || live.siteId === siteId) return null;
  return live.accountId === accountId ? STORE_LINKED_ELSEWHERE_MESSAGE : STORE_TAKEN_MESSAGE;
}

/**
 * Links an installed store to one of the account's sites. The caller has already checked the
 * session and the store pass; a site the account doesn't own is `{ ok: false }` (callers 404).
 * `startAudit`: hands off the first audit at once when the store's plan is already active (else
 * it waits for the hourly release).
 */
export async function linkShopifyStore(
  db: Db,
  input: { accountId: string; siteId: string; shop: string },
  opts: { startAudit?: StartAudit } = {},
): Promise<ShopifyResult> {
  const shop = normalizeShop(input.shop);
  if (!shop) return { ok: false, error: BAD_SHOP_MESSAGE };
  const install = await getInstallationRow(db, shop);
  if (!install || install.status !== "active") return { ok: false, error: NOT_INSTALLED_MESSAGE };
  const [site] = await db
    .select({ id: sites.id, accountId: sites.accountId, domain: sites.domain })
    .from(sites)
    .where(eq(sites.id, input.siteId));
  if (!site || site.accountId !== input.accountId) return { ok: false, error: SITE_NOT_FOUND_MESSAGE };
  if (!storeHosts(install).has(bare(site.domain))) {
    return { ok: false, error: wrongStoreMessage(install.shopPrimaryHost ?? shop) };
  }
  const held = await heldElsewhere(db, shop, site.id, input.accountId);
  if (held) return { ok: false, error: held };
  const [current] = await db.select().from(connections).where(eq(connections.siteId, site.id));
  // A WordPress connection that is still live (working or broken) holds a password: it goes first.
  if (current && current.platform === "wordpress" && current.status !== "disconnected") {
    return { ok: false, error: WORDPRESS_FIRST_MESSAGE };
  }

  const now = new Date();
  const values = {
    platform: "shopify" as const,
    status: "active" as const,
    shopDomain: shop,
    secretEnc: "",
    capabilities: shopifyCapabilities(parseScopes(install.scopes ?? "")),
    connectedAt: now,
    lastCheckedAt: now,
    lastError: null,
    wpUrl: "",
    wpUser: "",
    pluginVersion: null,
    seoPlugin: null,
  };
  let written: { siteId: string }[];
  let others: string[] = [];
  try {
    // The link and the end of another account's paid time for this store (spec D4) commit together.
    written = await db.transaction(async (tx) => {
      // The lock order of every billing write: the account's charge lock, then the store's row.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`shopify-charge:${input.accountId}`}))`);
      await tx.select({ shop: shopifyInstallations.shopDomain }).from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, shop)).for("update");
      const made = await tx
        .insert(connections)
        .values({ siteId: site.id, ...values })
        .onConflictDoUpdate({
          target: connections.siteId,
          set: values,
          // Checked again in the write: a WordPress connection made meanwhile (another tab) is kept.
          setWhere: sql`not (${connections.platform} = 'wordpress' and ${connections.status} <> 'disconnected')`,
        })
        .returning({ siteId: connections.siteId });
      if (made.length > 0) {
        others = await clearRemaindersForLink(tx as unknown as Db, shop, input.accountId);
        // An interrupted Cancel plan belonged to the link before this one: it grants this account nothing.
        await tx.update(shopifyInstallations).set({ billingCancelRequestedId: null }).where(eq(shopifyInstallations.shopDomain, shop));
      }
      return made;
    });
  } catch (err) {
    // Another link of the same store won the race (`connections_shop_uq`).
    const raced = await heldElsewhere(db, shop, site.id, input.accountId);
    if (raced) return { ok: false, error: raced };
    throw err;
  }
  if (written.length === 0) return { ok: false, error: WORDPRESS_FIRST_MESSAGE };
  for (const accountId of others) {
    try {
      await enforceSiteLimit(db, accountId);
    } catch (err) {
      console.error(`shopify link: site limit failed: ${err instanceof Error ? err.name : "unknown error"} ${shop}`);
    }
  }
  await keepAllowedAutoTypes(db, site.id);
  // Committed: the site limit applies again (a store over it is paused), and an account with a plan starts its first audits.
  await afterShopifyLinkChange(db, site.id, { startAudit: opts.startAudit, added: true });
  return { ok: true };
}

/**
 * Disconnects a site from its store: no capabilities, automatic types cut. The installation and
 * its tokens stay (the app is still installed), and nothing in the store is touched. The owner's
 * site limit is then applied again (`afterShopifyLinkChange`); no audit starts. Not for use inside a
 * transaction: the follow-up must see the committed link.
 */
export async function unlinkShopifyStore(db: Db, siteId: string, reason?: string): Promise<void> {
  await db
    .update(connections)
    .set({ status: "disconnected", capabilities: [], lastError: reason ?? null })
    .where(and(eq(connections.siteId, siteId), eq(connections.platform, "shopify")));
  await keepAllowedAutoTypes(db, siteId);
  // Committed: the account's plan may have changed with the link (a store's plan), so re-apply its site limit.
  await afterShopifyLinkChange(db, siteId);
}

/** The account the store is live-linked to (at most one row). */
function liveLinkAccount(t: Db, shop: string) {
  return t
    .select({ accountId: sites.accountId })
    .from(connections)
    .innerJoin(sites, eq(sites.id, connections.siteId))
    .where(and(eq(connections.shopDomain, shop), liveShopifyLink()))
    .limit(1);
}

/**
 * The app was removed in Shopify admin: both tokens wiped, plan cleared, the linked site
 * disconnected, and the charges HUI created there forgotten (Shopify ends them). When the store's stored
 * charge was active with a cycle end ahead (at most `REMAINDER_MAX_MS`), the account of its live link
 * keeps that plan as a remainder to that end (`grantRemainder`, which keeps a better one). A stored end
 * that has passed is rolled forward first (`rolledCycleEnd`): Shopify renewed the charge since HUI last
 * read it. Not when a cancel of that charge was asked for, since it may have ended before the renewal. A store installed again after `at` (or in any state but uninstalled) is left
 * alone. For a store already marked uninstalled the installation row is not written again, but
 * any of its connections still not disconnected are disconnected now: an earlier call that
 * failed after wiping the tokens is finished by the next one. `onlyIf` limits it to the
 * installation a caller probed (same status and installedAt, checked under the lock). True when
 * anything changed.
 */
export async function markUninstalled(
  db: Db,
  shop: string,
  at: Date,
  opts: { onlyIf?: { status: "error"; installedAt: Date }; now?: Date } = {},
): Promise<boolean> {
  const now = opts.now ?? new Date();
  const domain = normalizeShop(shop);
  if (!domain) return false;
  // One transaction holding the installation row (`for update`): the wipe and the disconnects
  // commit together, and a reinstall (whose upsert waits for the lock) lands either wholly before
  // (installed after `at`: untouched, its link kept) or wholly after (its link stays cut, F-22).
  const result = await db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    // The account of the store's live link: its charge lock first, then the store's row (the lock
    // order of createShopifyCharge and refreshShopifyBilling).
    const [owner] = await liveLinkAccount(t, domain);
    if (owner) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`shopify-charge:${owner.accountId}`}))`);
    const [row] = await t
      .select()
      .from(shopifyInstallations)
      .where(eq(shopifyInstallations.shopDomain, domain))
      .for("update");
    if (!row) return null;
    // A caller that decided on one installation (a probe) wipes only that one: a reinstall that
    // landed since (a new installedAt, or no longer `error`) is left alone.
    const only = opts.onlyIf;
    if (only && (row.status !== only.status || row.installedAt.getTime() !== only.installedAt.getTime())) {
      return { wiped: false, siteIds: [] as string[] };
    }
    const wipe = row.status !== "uninstalled" && row.installedAt.getTime() <= at.getTime();
    if (wipe) {
      // Shopify cancels the charge on an uninstall and credits nothing, so the account keeps the
      // store's plan to the cycle end HUI stored at its last Admin API read (spec D4). Only for the
      // account still linked under the lock it holds; nothing is asked of Shopify.
      const cancelled = row.billingCancelRequestedId !== null && row.billingCancelRequestedId === row.billingSubscriptionId;
      const end = cancelled ? row.billingPeriodEnd : rolledCycleEnd(row.billingPeriodEnd, row.billingInterval, now);
      const [still] = owner ? await liveLinkAccount(t, domain) : [];
      const kept = still && still.accountId === owner?.accountId ? remainderFromStored({ ...row, billingPeriodEnd: end }, now) : null;
      if (still && kept) await grantRemainder(t, { accountId: still.accountId, shopDomain: domain, shopName: row.shopName, ...kept }, now);
      await t
        .update(shopifyInstallations)
        .set({
          status: "uninstalled",
          accessEnc: "",
          refreshEnc: null,
          tokenExpiresAt: null,
          refreshExpiresAt: null,
          billingStatus: "none",
          billingPlan: null,
          // The paid time is settled here; an interrupted Cancel plan has nothing left to grant.
          billingCancelRequestedId: null,
          billingBillsFrom: null,
          billingDuplicateId: null,
          // A page never approved died with the app: after a reinstall it must hold no other store back.
          billingPendingSubscriptionId: null,
          billingPendingCreatedAt: null,
          uninstalledAt: at,
          updatedAt: new Date(),
        })
        .where(eq(shopifyInstallations.shopDomain, domain));
      await t.delete(shopifyCreatedCharges).where(eq(shopifyCreatedCharges.shopDomain, domain));
    }
    // Only a store that is uninstalled now has its links cut, so a reinstall (active or error)
    // keeps its connection. A store already uninstalled whose link is still live (an earlier call
    // that failed part way) is finished here.
    if (!wipe && row.status !== "uninstalled") return { wiped: false, siteIds: [] as string[] };
    const linked = await t
      .update(connections)
      .set({ status: "disconnected", capabilities: [], lastError: UNINSTALLED_MESSAGE })
      .where(and(eq(connections.shopDomain, domain), liveShopifyLink()))
      .returning({ siteId: connections.siteId });
    for (const { siteId } of linked) await keepAllowedAutoTypes(t, siteId);
    return { wiped: wipe, siteIds: linked.map((l) => l.siteId) };
  });
  if (!result) return false;
  // Committed: the store's plan no longer counts for the account, so its site limit applies again.
  for (const siteId of result.siteIds) await afterShopifyLinkChange(db, siteId);
  return result.wiped || result.siteIds.length > 0;
}

/**
 * Whether HUI can use the store's token now (one `shop { id }` query), and when the store was
 * installed. When it works, the store's links in `error` are healed (`healBrokenLinks`). A rejected token doesn't work (the token store has already marked the
 * installation); a Shopify hiccup still counts as working, so a merchant isn't sent through
 * OAuth again (a new grant retires the token a worker may be using).
 */
export async function installationWorks(
  db: Db,
  shop: string,
  fetch: FetchLike = safeFetch,
): Promise<{ works: boolean; installedAt: Date | null }> {
  const domain = normalizeShop(shop);
  if (!domain) return { works: false, installedAt: null };
  const install = await getInstallationRow(db, domain);
  if (!install) return { works: false, installedAt: null };
  if (install.status !== "active") return { works: false, installedAt: install.installedAt };
  try {
    await shopifyStoreClient(db, domain, { fetch }).query(SHOP_CHECK);
    // The token works: a link left in `error` (a reinstall that died half way, or a rejection
    // that raced a reinstall) works again too (M2). Only while the installation is still active.
    const after = await getInstallationRow(db, domain);
    if (after?.status === "active") await healBrokenLinks(db, domain, parseScopes(after.scopes ?? ""), new Date());
    return { works: true, installedAt: install.installedAt };
  } catch (err) {
    if (err instanceof ConnectorError && err.transient) return { works: true, installedAt: install.installedAt };
    if (!(err instanceof ConnectorError) || err.authFailed) return { works: false, installedAt: install.installedAt };
    // Refused for another reason (403, store unavailable): it works as far as the token goes,
    // unless the installation stopped being active meanwhile.
    const after = await getInstallationRow(db, domain);
    return { works: after?.status === "active", installedAt: after?.installedAt ?? null };
  }
}

/** A stored access token this close to its end isn't used to probe: an expiring token's 401 proves nothing. */
const PROBE_MARGIN_MS = 60_000;

/** What `probeBrokenInstallation` found; `installedAt` is the installation the verdict is about. */
export type ProbeResult = { result: "rejected"; installedAt: Date } | { result: "installed" | "unknown" };
const UNKNOWN: ProbeResult = { result: "unknown" };

/**
 * For a store in `error` (its token was rejected once and the app may have been removed with the
 * uninstall webhook lost): asks Shopify whether HUI is still installed.
 *
 * With an in-date access token: one `shop { id }` query with it. Otherwise (the usual case for
 * `shop/redact`, sent 48 hours after an uninstall, and an `error` row is never kept fresh): the
 * refresh token (90 days) is exchanged under the installation row's lock, the way the token store
 * refreshes; Shopify refusing it is authoritative (removing the app revokes it). An accepted
 * refresh stores the rotated pair at once (the old refresh token died when Shopify answered),
 * then the new access token is used for the `shop { id }` query.
 *
 * `"rejected"`: Shopify refused the token or the refresh; `"installed"`: the store answered, or
 * refused for another reason; `"unknown"`: not in `error`, nothing in date to ask with, or the
 * row changed under the lock, so nothing was decided. Throws a transient `ConnectorError` when
 * Shopify can't be reached, so the caller can try again later.
 */
export async function probeBrokenInstallation(
  db: Db,
  shop: string,
  fetch: FetchLike = safeFetch,
  now: Date = new Date(),
): Promise<ProbeResult> {
  const domain = normalizeShop(shop);
  if (!domain) return UNKNOWN;
  const install = await getInstallationRow(db, domain);
  if (!install || install.status !== "error") return UNKNOWN;
  const rejected: ProbeResult = { result: "rejected", installedAt: install.installedAt };

  let token: string;
  if (install.accessEnc && install.tokenExpiresAt && install.tokenExpiresAt.getTime() - now.getTime() >= PROBE_MARGIN_MS) {
    try {
      token = decryptSecret(install.accessEnc, SECRET_CONTEXT.shopifyAccessToken(domain));
    } catch {
      return UNKNOWN;
    }
  } else {
    const refreshed = await refreshBrokenInstallation(db, domain, install.installedAt, fetch, now);
    if (refreshed === "rejected") return rejected;
    if (refreshed === null) return UNKNOWN;
    token = refreshed;
  }

  try {
    const client = shopifyClient({
      shopDomain: domain,
      getToken: async (o) => {
        if (o?.rejected !== undefined) throw new ConnectorError(UNINSTALLED_MESSAGE, { authFailed: true });
        return token;
      },
      fetch,
    });
    await client.query(SHOP_CHECK);
    return { result: "installed" };
  } catch (err) {
    if (err instanceof ConnectorError && err.authFailed) return rejected;
    if (err instanceof ConnectorError && !err.transient) return { result: "installed" };
    throw err;
  }
}

/**
 * The refresh behind `probeBrokenInstallation`, holding the installation row (`for update`): only
 * for the same `error` installation the caller read. Returns the new access token (the rotated
 * pair stored; status and error left as they are), `"rejected"` when Shopify refused the refresh
 * token, or null when there is nothing to ask with (no app config, no readable or in-date refresh
 * token, the row changed) or Shopify refused for another reason. Throws when Shopify can't be reached.
 */
async function refreshBrokenInstallation(
  db: Db,
  domain: string,
  installedAt: Date,
  fetch: FetchLike,
  now: Date,
): Promise<string | "rejected" | null> {
  const app = shopifyApp();
  if (!app) return null;
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(shopifyInstallations)
      .where(eq(shopifyInstallations.shopDomain, domain))
      .for("update");
    if (!row || row.status !== "error" || row.installedAt.getTime() !== installedAt.getTime()) return null;
    if (!row.refreshEnc || !row.refreshExpiresAt || row.refreshExpiresAt.getTime() <= now.getTime()) return null;
    let refresh: string;
    try {
      refresh = decryptSecret(row.refreshEnc, SECRET_CONTEXT.shopifyRefreshToken(domain));
    } catch {
      return null;
    }
    let tokens: ShopifyTokens;
    try {
      tokens = await refreshShopifyTokens(domain, refresh, app, fetch, now);
    } catch (err) {
      if (err instanceof ConnectorError && err.authFailed) return "rejected";
      if (err instanceof ConnectorError && !err.transient) return null;
      throw err;
    }
    await tx
      .update(shopifyInstallations)
      .set({
        accessEnc: encryptSecret(tokens.accessToken, SECRET_CONTEXT.shopifyAccessToken(domain)),
        refreshEnc: encryptSecret(tokens.refreshToken, SECRET_CONTEXT.shopifyRefreshToken(domain)),
        tokenExpiresAt: tokens.accessExpiresAt,
        refreshExpiresAt: tokens.refreshExpiresAt,
        updatedAt: new Date(),
      })
      .where(eq(shopifyInstallations.shopDomain, domain));
    return tokens.accessToken;
  });
}

/**
 * Re-reads the store's name and primary domain (the daily Admin API call, and the connection
 * card's check), and the connection's capabilities from the granted scopes. A transient error
 * leaves everything as it was; a rejected token has already been marked by the token store.
 */
export async function refreshShopifyConnection(
  db: Db,
  siteId: string,
  fetch: FetchLike = safeFetch,
  now: Date = new Date(),
): Promise<void> {
  const [row] = await db.select().from(connections).where(eq(connections.siteId, siteId));
  if (!row || row.platform !== "shopify" || row.status !== "active" || !row.shopDomain) return;
  const shop = row.shopDomain;
  const install = await getInstallationRow(db, shop);
  if (!install || install.status !== "active") return;
  let data: { shop?: unknown };
  try {
    data = await shopifyStoreClient(db, shop, { fetch, now }).query<{ shop?: unknown }>(SHOP_REFRESH);
  } catch (err) {
    if (!(err instanceof ConnectorError)) throw err;
    console.error(`shopify check: ${err.name} for ${shop}`);
    return;
  }
  const s = isRecord(data.shop) ? data.shop : null;
  if (!s) return;
  const name = str(s.name);
  const primaryHost = hostOf(isRecord(s.primaryDomain) ? s.primaryDomain.host : null);
  await db
    .update(shopifyInstallations)
    .set({
      ...(name ? { shopName: name } : {}),
      ...(primaryHost ? { shopPrimaryHost: primaryHost } : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(shopifyInstallations.shopDomain, shop), eq(shopifyInstallations.status, "active")));
  const capabilities = shopifyCapabilities(parseScopes(install.scopes ?? ""));
  // Still this store's live link: the site may have been relinked or disconnected meanwhile.
  const touched = await db
    .update(connections)
    .set({ lastCheckedAt: now, capabilities })
    .where(
      and(
        eq(connections.siteId, siteId),
        eq(connections.platform, "shopify"),
        eq(connections.shopDomain, shop),
        eq(connections.status, "active"),
      ),
    )
    .returning({ siteId: connections.siteId });
  if (touched.length > 0) await keepAllowedAutoTypes(db, siteId);
}
