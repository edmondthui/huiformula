/**
 * One-click WordPress connect through WordPress core's app authorization screen
 * (`wp-admin/authorize-application.php`, WordPress 5.6+). The owner approves HUI in their own
 * wp-admin; WordPress creates the Application Password and sends it back to `/api/wp/callback`.
 */
import { randomBytes } from "node:crypto";
import { safeFetch, type FetchLike } from "@/lib/crawl/safe-fetch";
import { deriveSubkey, openWithKey, sealWithKey } from "@/lib/crypto/secrets";
import { CONNECTOR_USER_AGENT } from "./wp-client";

export const WP_APP_NAME = "HUI";
/** Fixed so WordPress lists every HUI password under one app. */
export const WP_APP_ID = "5f0c8a52-3d1e-4b7a-9c2f-8e6d4a1b0c37";
export const WP_AUTH_COOKIE = "hui_wp_auth";
export const WP_AUTH_COOKIE_PATH = "/api/wp";
export const WP_AUTH_TTL_SECONDS = 30 * 60;
/** Holds the cleaned connect error for the Settings page after a failed callback. */
export const WP_ERROR_COOKIE = "hui_wp_error";
export const WP_ERROR_TTL_SECONDS = 120;
export const EXPIRED_MESSAGE = "That WordPress connection attempt expired. Press Connect WordPress again.";
export const UNUSED_PASSWORD_NOTE =
  ' Remove the unused "HUI" Application Password in WordPress under Users → Profile.';
export const APP_PASSWORDS_OFF_MESSAGE =
  "This WordPress site has Application Passwords turned off (often by a security plugin). Turn them on, or connect with an Application Password below.";

export interface WpAuthState {
  siteId: string;
  accountId: string;
  /** The normalized WordPress address the owner is connecting (`https://host`). */
  wpUrl: string;
  nonce: string;
  exp: number;
}

/** HKDF purpose for the state cookie's key: a subkey of the master key, never the master key itself. */
const STATE_KEY_INFO = "hui/wp-state";
const STATE_AAD = WP_AUTH_COOKIE;

/** Seals the state (AES-GCM with a key derived from the secrets key: private and tamper-proof). */
export function sealWpAuthState(
  s: Pick<WpAuthState, "siteId" | "accountId" | "wpUrl">,
  now = Date.now(),
): { cookie: string; nonce: string } {
  const nonce = randomBytes(16).toString("base64url");
  const state: WpAuthState = { ...s, nonce, exp: now + WP_AUTH_TTL_SECONDS * 1000 };
  const sealed = sealWithKey(JSON.stringify(state), deriveSubkey(STATE_KEY_INFO), STATE_AAD);
  return { cookie: Buffer.from(sealed).toString("base64url"), nonce };
}

/** The state when the cookie decrypts, is well formed and unexpired; otherwise null. */
export function openWpAuthState(cookie: string | undefined, now = Date.now()): WpAuthState | null {
  if (!cookie) return null;
  try {
    const sealed = Buffer.from(cookie, "base64url").toString("utf8");
    const s = JSON.parse(openWithKey(sealed, deriveSubkey(STATE_KEY_INFO), STATE_AAD)) as Partial<WpAuthState>;
    if (
      typeof s.siteId !== "string" ||
      typeof s.accountId !== "string" ||
      typeof s.wpUrl !== "string" ||
      typeof s.nonce !== "string" ||
      typeof s.exp !== "number"
    ) {
      return null;
    }
    return s.exp > now ? (s as WpAuthState) : null;
  } catch {
    return null;
  }
}

export type AuthorizeEndpoint = { ok: true; url: string } | { ok: false; error: string };

/**
 * Finds the site's authorization screen from the REST index. Application Passwords reported
 * off: refused. An index HUI can't read: core's default path (WordPress itself explains any
 * problem there). An endpoint on another host or not https is ignored for the default.
 */
export async function findAuthorizeEndpoint(wpUrl: string, fetch: FetchLike = safeFetch): Promise<AuthorizeEndpoint> {
  const fallback = `${wpUrl}/wp-admin/authorize-application.php`;
  let index: unknown;
  try {
    const res = await fetch(`${wpUrl}/wp-json/`, {
      headers: { Accept: "application/json", "User-Agent": CONNECTOR_USER_AGENT },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { ok: true, url: fallback };
    index = await res.json();
  } catch {
    return { ok: true, url: fallback };
  }
  if (!index || typeof index !== "object" || !("namespaces" in index)) return { ok: true, url: fallback };
  const auth = (index as { authentication?: Record<string, { endpoints?: { authorization?: unknown } }> }).authentication;
  // No `authentication` key at all (very old WordPress, or a plugin trimmed the index): let
  // WordPress's own screen decide. Core sends `[]` when no method is on, an object otherwise.
  if (auth === undefined) return { ok: true, url: fallback };
  const endpoint = !Array.isArray(auth) ? auth["application-passwords"]?.endpoints?.authorization : undefined;
  if (typeof endpoint !== "string") return { ok: false, error: APP_PASSWORDS_OFF_MESSAGE };
  try {
    const u = new URL(endpoint);
    if (u.protocol === "https:" && u.host === new URL(wpUrl).host) return { ok: true, url: u.toString() };
  } catch {
    // not a URL: the default path
  }
  return { ok: true, url: fallback };
}

/** The URL to send the owner to: WordPress's Approve screen for HUI. */
export function buildAuthorizeUrl(endpoint: string, callbackUrl: string): string {
  const url = new URL(endpoint);
  url.searchParams.set("app_name", WP_APP_NAME);
  url.searchParams.set("app_id", WP_APP_ID);
  url.searchParams.set("success_url", callbackUrl);
  url.searchParams.set("reject_url", callbackUrl);
  return url.toString();
}

export const wpCallbackUrl = (base: string, nonce: string) =>
  `${base.replace(/\/+$/, "")}${WP_AUTH_COOKIE_PATH}/callback?state=${encodeURIComponent(nonce)}`;
