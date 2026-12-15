/**
 * Cloudflare Turnstile server-side verification for HUI's public forms (free audit, waitlist).
 *
 * Feature-flagged: verification only runs when BOTH `TURNSTILE_SECRET_KEY` and
 * `NEXT_PUBLIC_TURNSTILE_SITE_KEY` are set. With either unset the forms render no widget (site key)
 * or send no token we could check (secret), so we skip and behave exactly as before.
 */

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
/** Cloudflare's documented maximum token length; anything longer is not a real token. */
const MAX_TOKEN_LENGTH = 2048;
const DEFAULT_TIMEOUT_MS = 3000;

/**
 * - skipped: Turnstile is not configured; treat as allowed.
 * - passed: Cloudflare confirmed the token.
 * - failed: no token, a malformed token, or Cloudflare rejected it (bot, expired, reused).
 * - unavailable: Cloudflare could not be reached or answered garbage; the caller picks fail open/closed.
 */
export type TurnstileOutcome = "skipped" | "passed" | "failed" | "unavailable";

export function turnstileEnabled(): boolean {
  return Boolean(process.env.TURNSTILE_SECRET_KEY?.trim() && process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim());
}

export async function verifyTurnstile(
  token: unknown,
  ip: string,
  opts: { timeoutMs?: number; fetch?: typeof fetch } = {},
): Promise<TurnstileOutcome> {
  if (!turnstileEnabled()) return "skipped";
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) return "failed";

  const body: Record<string, string> = { secret: process.env.TURNSTILE_SECRET_KEY!.trim(), response: token };
  // clientIp() answers "unknown" when no proxy header is present; don't send that to Cloudflare.
  if (ip && ip !== "unknown") body.remoteip = ip;

  const doFetch = opts.fetch ?? fetch;
  try {
    const res = await doFetch(SITEVERIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    if (!res.ok) return "unavailable";
    const data = (await res.json()) as { success?: unknown; "error-codes"?: unknown };
    if (data?.success === true) return "passed";
    // A bad secret is our misconfiguration, not the visitor's fault: surface it in logs.
    const codes = Array.isArray(data?.["error-codes"]) ? (data["error-codes"] as unknown[]).map(String) : [];
    if (codes.some((c) => c.includes("secret"))) {
      console.warn(`turnstile: siteverify reported a secret problem: ${codes.join(",")}`);
    }
    return "failed";
  } catch {
    return "unavailable";
  }
}
