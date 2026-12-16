/**
 * Shopify OAuth primitives: shop-domain check, request/webhook signatures, the two sealed
 * cookies (install state, store pass), authorize URL and the expiring offline token calls.
 *
 * No function here turns user input into a shop domain: the only source of a shop is a
 * Shopify-signed request, and `isShopDomain` is the only check on it.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { safeFetch, type FetchLike } from "@/lib/crawl/safe-fetch";
import { openCookie, sealCookie } from "@/lib/crypto/secrets";
import { ConnectorError } from "./types";

export const SHOPIFY_SCOPES = ["write_products", "write_content", "write_files"] as const;

export const SHOPIFY_STATE_COOKIE = "hui_shopify_auth";
export const SHOPIFY_STATE_PATH = "/api/shopify";
export const SHOPIFY_STATE_TTL_SECONDS = 10 * 60;

export const SHOPIFY_PASS_COOKIE = "hui_shopify_store";
export const SHOPIFY_PASS_TTL_SECONDS = 60 * 60;

const STATE_KEY_INFO = "hui/shopify-state";
const PASS_KEY_INFO = "hui/shopify-pass";

const SHOP_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$/;
const MAX_SHOP_LENGTH = 255;
const TOKEN_TIMEOUT_MS = 20_000;
const DEFAULT_REFRESH_TTL_SECONDS = 90 * 24 * 60 * 60;

const NO_REFRESHABLE_TOKEN = "Shopify didn't give HUI a refreshable token.";
const AUTH_FAILED_MESSAGE = "Shopify didn't accept HUI's request. Open HUI from your Shopify admin to reconnect.";
const TRANSIENT_MESSAGE = "Could not reach Shopify.";
const REFUSED_MESSAGE = "Shopify refused HUI's request.";
const BAD_SHOP_MESSAGE = "HUI won't send a request to that store address.";

export function shopifyApp(): { clientId: string; clientSecret: string } | null {
  const clientId = process.env.SHOPIFY_CLIENT_ID?.trim();
  const clientSecret = process.env.SHOPIFY_CLIENT_SECRET?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

export function isShopDomain(shop: string): boolean {
  return typeof shop === "string" && shop.length <= MAX_SHOP_LENGTH && SHOP_RE.test(shop);
}

/** The shop trimmed and lowercased when it is a myshopify domain; otherwise null. */
export function normalizeShop(s: string | null | undefined): string | null {
  if (typeof s !== "string") return null;
  const shop = s.trim().toLowerCase();
  return isShopDomain(shop) ? shop : null;
}

/** Replay guard for a signed query: `timestamp` (integer seconds) within `maxSkewSec` of now, either side. */
export function isFreshShopifyTimestamp(timestamp: string | null, now: Date, maxSkewSec = 300): boolean {
  if (!timestamp || !/^\d{1,12}$/.test(timestamp)) return false;
  return Math.abs(Math.floor(now.getTime() / 1000) - Number(timestamp)) <= maxSkewSec;
}

/** Splits the scope string exactly as Shopify returns it (comma separated) into names. */
export function parseScopes(s: string): string[] {
  return s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
}

/** The required scopes not in `granted`. */
export function missingScopes(granted: string[]): string[] {
  const have = new Set(granted);
  return SHOPIFY_SCOPES.filter((s) => !have.has(s));
}

function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Shopify's query signature: every param but `hmac`, sorted by key, `k=v` joined with `&`, hex HMAC-SHA256. */
export function verifyQueryHmac(params: URLSearchParams, clientSecret: string): boolean {
  const given = params.get("hmac");
  if (!given || !clientSecret) return false;
  const message = [...params.entries()]
    .filter(([k]) => k !== "hmac")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const expected = createHmac("sha256", clientSecret).update(message).digest("hex");
  return safeEqual(Buffer.from(expected, "utf8"), Buffer.from(given, "utf8"));
}

/** `X-Shopify-Hmac-Sha256`: base64 HMAC-SHA256 of the raw body. */
export function verifyWebhookHmac(rawBody: string | Uint8Array, header: string | null, clientSecret: string): boolean {
  if (!header || !clientSecret) return false;
  const hmac = createHmac("sha256", clientSecret);
  const expected = (typeof rawBody === "string" ? hmac.update(rawBody, "utf8") : hmac.update(rawBody)).digest("base64");
  return safeEqual(Buffer.from(expected, "utf8"), Buffer.from(header, "utf8"));
}

/** Install state: not bound to an account, because nobody is signed in yet. */
export interface ShopifyAuthState {
  shop: string;
  nonce: string;
  exp: number;
}

export function sealShopifyState(shop: string, now = Date.now()): { cookie: string; nonce: string } {
  const nonce = randomBytes(16).toString("base64url");
  const cookie = sealCookie(STATE_KEY_INFO, SHOPIFY_STATE_COOKIE, { shop, nonce }, SHOPIFY_STATE_TTL_SECONDS, now);
  return { cookie, nonce };
}

export function openShopifyState(cookie: string | undefined, now = Date.now()): ShopifyAuthState | null {
  return openCookie<ShopifyAuthState>(
    STATE_KEY_INFO,
    SHOPIFY_STATE_COOKIE,
    cookie,
    (v): v is Omit<ShopifyAuthState, "exp"> =>
      !!v && typeof (v as ShopifyAuthState).shop === "string" && typeof (v as ShopifyAuthState).nonce === "string",
    now,
  );
}

/** Proof that this browser came from the store's Shopify admin; issued only after an HMAC check. */
export interface ShopifyStorePass {
  shop: string;
  installedAt: number;
  exp: number;
}

export function sealStorePass(p: Pick<ShopifyStorePass, "shop" | "installedAt">, now = Date.now()): string {
  return sealCookie(
    PASS_KEY_INFO,
    SHOPIFY_PASS_COOKIE,
    { shop: p.shop, installedAt: p.installedAt },
    SHOPIFY_PASS_TTL_SECONDS,
    now,
  );
}

export function openStorePass(cookie: string | undefined, now = Date.now()): ShopifyStorePass | null {
  return openCookie<ShopifyStorePass>(
    PASS_KEY_INFO,
    SHOPIFY_PASS_COOKIE,
    cookie,
    (v): v is Omit<ShopifyStorePass, "exp"> =>
      !!v &&
      typeof (v as ShopifyStorePass).shop === "string" &&
      typeof (v as ShopifyStorePass).installedAt === "number",
    now,
  );
}

export const shopifyRedirectUri = (base: string) => `${base.replace(/\/+$/, "")}/api/shopify/callback`;

export function buildShopifyAuthorizeUrl(shop: string, clientId: string, redirectUri: string, nonce: string): string {
  if (!isShopDomain(shop)) throw new ConnectorError(BAD_SHOP_MESSAGE);
  const url = new URL(`https://${shop}/admin/oauth/authorize`);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("scope", SHOPIFY_SCOPES.join(","));
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", nonce);
  return url.toString();
}

export interface ShopifyTokens {
  accessToken: string;
  refreshToken: string;
  /** Shopify's `scope` value exactly as returned: what `shopify_installations.scopes` stores. */
  scope: string;
  scopes: string[];
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
}

type App = { clientId: string; clientSecret: string };

async function tokenRequest(
  shop: string,
  form: Record<string, string>,
  fetch: FetchLike,
  now: Date,
): Promise<ShopifyTokens> {
  if (!isShopDomain(shop)) throw new ConnectorError(BAD_SHOP_MESSAGE);
  let res: Response;
  try {
    res = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  } catch {
    throw new ConnectorError(TRANSIENT_MESSAGE, { transient: true });
  }
  if (res.status === 400 || res.status === 401) throw new ConnectorError(AUTH_FAILED_MESSAGE, { authFailed: true });
  if (res.status === 429 || res.status >= 500) throw new ConnectorError(TRANSIENT_MESSAGE, { transient: true });
  if (!res.ok) throw new ConnectorError(REFUSED_MESSAGE);

  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch {
    throw new ConnectorError(TRANSIENT_MESSAGE, { transient: true });
  }
  // JSON `null` (or any non-object) has no tokens: the same answer as an object without them.
  const body: Record<string, unknown> = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  const accessToken = body.access_token;
  const refreshToken = body.refresh_token;
  const expiresIn = body.expires_in;
  if (
    typeof accessToken !== "string" ||
    !accessToken ||
    typeof refreshToken !== "string" ||
    !refreshToken ||
    typeof expiresIn !== "number" ||
    !(expiresIn > 0)
  ) {
    throw new ConnectorError(NO_REFRESHABLE_TOKEN, { authFailed: true });
  }
  const rawScope = typeof body.scope === "string" ? body.scope : "";
  const refreshIn =
    typeof body.refresh_token_expires_in === "number" && body.refresh_token_expires_in > 0
      ? body.refresh_token_expires_in
      : DEFAULT_REFRESH_TTL_SECONDS;
  return {
    accessToken,
    refreshToken,
    scope: rawScope,
    scopes: parseScopes(rawScope),
    accessExpiresAt: new Date(now.getTime() + expiresIn * 1000),
    refreshExpiresAt: new Date(now.getTime() + refreshIn * 1000),
  };
}

/** Code for an expiring offline token (access about 1 hour, refresh 90 days, rotating). */
export function exchangeShopifyCode(
  shop: string,
  code: string,
  app: App,
  fetch: FetchLike = safeFetch,
  now = new Date(),
): Promise<ShopifyTokens> {
  return tokenRequest(
    shop,
    { client_id: app.clientId, client_secret: app.clientSecret, code, expiring: "1" },
    fetch,
    now,
  );
}

export function refreshShopifyTokens(
  shop: string,
  refreshToken: string,
  app: App,
  fetch: FetchLike = safeFetch,
  now = new Date(),
): Promise<ShopifyTokens> {
  return tokenRequest(
    shop,
    {
      client_id: app.clientId,
      client_secret: app.clientSecret,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    },
    fetch,
    now,
  );
}
