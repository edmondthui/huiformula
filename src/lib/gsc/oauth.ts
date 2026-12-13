import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const GSC_STATE_COOKIE = "gsc_state";
export const GSC_STATE_TTL_SECONDS = 600;
/** openid/email identify the connected Google account (R11); webmasters.readonly is the only Search Console scope. */
export const GSC_READ_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
export const GSC_SCOPE = `openid email ${GSC_READ_SCOPE}`;
export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const GSC_SITES_URL = "https://www.googleapis.com/webmasters/v3/sites";

/** True when `email` is in HUI_GSC_BETA_EMAILS (comma-separated, case/whitespace-insensitive). */
export function isGscBetaUser(email: string): boolean {
  const target = email.trim().toLowerCase();
  if (!target) return false;
  return (process.env.HUI_GSC_BETA_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .some((e) => e !== "" && e === target);
}

export function gscClient(): { clientId: string; clientSecret: string } | null {
  const clientId = process.env.GSC_GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GSC_GOOGLE_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET;
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

export function gscRedirectUri(): string {
  return `${process.env.BETTER_AUTH_URL ?? ""}/api/gsc/callback`;
}

/** The Google consent URL. `state` is the CSRF nonce that is also bound inside the signed cookie. */
export function buildAuthUrl({ state }: { siteId: string; state: string }): string {
  const client = gscClient();
  const params = new URLSearchParams({
    client_id: client?.clientId ?? "",
    redirect_uri: gscRedirectUri(),
    response_type: "code",
    scope: GSC_SCOPE,
    access_type: "offline",
    prompt: "consent",
    state,
  });
  return `${GOOGLE_AUTH_URL}?${params.toString()}`;
}

/** Picks the Search Console property for a site: domain property, else exact URL-prefix property; never an unverified one. */
export function pickProperty(
  siteDomain: string,
  siteOrigin: string,
  entries: { siteUrl: string; permissionLevel: string }[],
): string | null {
  const usable = entries.filter((e) => e.permissionLevel !== "siteUnverifiedUser");
  const domain = `sc-domain:${siteDomain.toLowerCase()}`;
  const byDomain = usable.find((e) => e.siteUrl.toLowerCase() === domain);
  if (byDomain) return byDomain.siteUrl;
  const prefix = `${siteOrigin.replace(/\/+$/, "").toLowerCase()}/`;
  return usable.find((e) => e.siteUrl.toLowerCase() === prefix)?.siteUrl ?? null;
}

export type GscState = { siteId: string; accountId: string; nonce: string; exp: number };

function key(): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) throw new Error("BETTER_AUTH_SECRET is not set");
  return secret;
}

function mac(payload: string): Buffer {
  return createHmac("sha256", key()).update(payload).digest();
}

/** Signs siteId + accountId + a fresh nonce + expiry as `<payload>.<hmac>` (both base64url). */
export function signState(siteId: string, accountId: string, now = Date.now()): { cookie: string; nonce: string } {
  const nonce = randomBytes(16).toString("base64url");
  const state: GscState = { siteId, accountId, nonce, exp: now + GSC_STATE_TTL_SECONDS * 1000 };
  const payload = Buffer.from(JSON.stringify(state)).toString("base64url");
  return { cookie: `${payload}.${mac(payload).toString("base64url")}`, nonce };
}

/** Returns the state when the signature is valid (constant-time) and unexpired, else null. */
export function verifyState(cookie: string | undefined, now = Date.now()): GscState | null {
  if (!cookie) return null;
  const [payload, sig, ...rest] = cookie.split(".");
  if (!payload || !sig || rest.length) return null;
  const given = Buffer.from(sig, "base64url");
  const expected = mac(payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const s = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<GscState>;
    if (typeof s.siteId !== "string" || typeof s.accountId !== "string" || typeof s.nonce !== "string" || typeof s.exp !== "number") {
      return null;
    }
    return s.exp > now ? (s as GscState) : null;
  } catch {
    return null;
  }
}

/** Constant-time string equality (used for the nonce echoed back by Google). */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * Reads the verified email from the id_token payload. The token comes straight from Google's
 * token endpoint over TLS, so decoding without verifying its signature is acceptable here.
 */
export function emailFromIdToken(idToken: string | undefined): string | null {
  const part = idToken?.split(".")[1];
  if (!part) return null;
  try {
    const p = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { email?: unknown; email_verified?: unknown };
    const verified = p.email_verified === true || p.email_verified === "true";
    return verified && typeof p.email === "string" && p.email ? p.email : null;
  } catch {
    return null;
  }
}
