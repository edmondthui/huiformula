import type { Db } from "@/lib/db/client";
import { consumeRateLimit, type RateLimit } from "@/lib/http/rate-limit";

/** Per-recipient caps for auth emails: 1 per 5 minutes and 5 per day per address. */
export const AUTH_EMAIL_LIMITS: RateLimit[] = [
  { windowMs: 5 * 60 * 1000, max: 1 },
  { windowMs: 24 * 60 * 60 * 1000, max: 5 },
];

export interface AuthEmailDeps {
  db: Db;
  send: (msg: { to: string; subject: string; html: string }) => Promise<unknown>;
  now: () => Date;
}

/**
 * Sends an auth email (verification, password reset) unless the recipient is over
 * AUTH_EMAIL_LIMITS, counted in the database so every serverless instance shares it. Over the
 * limit it skips silently: Better Auth still answers success, so the response doesn't reveal it.
 * Send failures are logged (error name only) and swallowed; the user can request a resend.
 */
export async function sendThrottledAuthEmail(
  deps: AuthEmailDeps,
  kind: "verify" | "reset",
  msg: { to: string; subject: string; html: string },
): Promise<"sent" | "skipped" | "failed"> {
  const allowed = await consumeRateLimit(deps.db, {
    bucket: `auth-email:${kind}`,
    key: msg.to.trim().toLowerCase(),
    limits: AUTH_EMAIL_LIMITS,
    now: deps.now(),
  });
  if (!allowed) return "skipped";
  try {
    await deps.send(msg);
    return "sent";
  } catch (err) {
    console.error(`${kind} email failed:`, err instanceof Error ? err.name : "unknown");
    return "failed";
  }
}
