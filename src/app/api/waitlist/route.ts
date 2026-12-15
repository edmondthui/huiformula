import { z } from "zod";
import { db } from "@/lib/db/client";
import { waitlist } from "@/lib/db/schema";
import { consumeRateLimit } from "@/lib/http/rate-limit";
import { clientIp, rejectUnlessJsonSameOrigin } from "@/lib/http/request";

const Body = z.object({ email: z.string().trim().toLowerCase().max(254).pipe(z.email()) });

/** Per IP: 5 waitlist submissions an hour. */
const WAITLIST_LIMITS = [{ windowMs: 60 * 60 * 1000, max: 5 }];

/** POST /api/waitlist { email } -> { ok: true }. Idempotent: a repeat signup is not an error. 415/403/429 on guard failures. */
export async function POST(req: Request): Promise<Response> {
  const rejected = rejectUnlessJsonSameOrigin(req);
  if (rejected) return rejected;
  const allowed = await consumeRateLimit(db, { bucket: "waitlist-ip", key: clientIp(req.headers), limits: WAITLIST_LIMITS });
  if (!allowed) return Response.json({ error: "rate_limited" }, { status: 429 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "invalid_email" }, { status: 400 });
  await db.insert(waitlist).values({ email: parsed.data.email }).onConflictDoNothing({ target: waitlist.email });
  return Response.json({ ok: true });
}
