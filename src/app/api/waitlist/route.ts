import { z } from "zod";
import { db } from "@/lib/db/client";
import { waitlist } from "@/lib/db/schema";
import { consumeRateLimit } from "@/lib/http/rate-limit";
import { clientIp, rejectUnlessJsonSameOrigin } from "@/lib/http/request";
import { verifyTurnstile } from "@/lib/http/turnstile";

const Body = z.object({ email: z.string().trim().toLowerCase().max(254).pipe(z.email()) });

/** Per IP: 5 waitlist submissions an hour. */
const WAITLIST_LIMITS = [{ windowMs: 60 * 60 * 1000, max: 5 }];

/**
 * POST /api/waitlist { email, turnstileToken? } -> { ok: true }. Idempotent: a repeat signup is not an
 * error. 415/403/429 on guard failures, 400 captcha_failed when the bot check rejects the token.
 */
export async function POST(req: Request): Promise<Response> {
  const rejected = rejectUnlessJsonSameOrigin(req);
  if (rejected) return rejected;
  const json: unknown = await req.json().catch(() => null);
  const ip = clientIp(req.headers);
  // Bot check before the rate limiter, so a bot can't burn a real visitor's hourly allowance from a
  // shared IP. No-op unless Turnstile is configured. Fails OPEN when Cloudflare is unreachable: a
  // waitlist row costs nothing, the IP rate limit still applies, and losing real signups during a
  // Cloudflare outage is worse than a few junk emails.
  const token = json && typeof json === "object" ? (json as { turnstileToken?: unknown }).turnstileToken : undefined;
  const captcha = await verifyTurnstile(token, ip);
  if (captcha === "failed") return Response.json({ error: "captcha_failed" }, { status: 400 });
  if (captcha === "unavailable") console.warn("turnstile: siteverify unreachable; accepting waitlist signup (fail open)");
  const allowed = await consumeRateLimit(db, { bucket: "waitlist-ip", key: ip, limits: WAITLIST_LIMITS });
  if (!allowed) return Response.json({ error: "rate_limited" }, { status: 429 });
  const parsed = Body.safeParse(json);
  if (!parsed.success) return Response.json({ error: "invalid_email" }, { status: 400 });
  await db.insert(waitlist).values({ email: parsed.data.email }).onConflictDoNothing({ target: waitlist.email });
  return Response.json({ ok: true });
}
