import { z } from "zod";
import { db } from "@/lib/db/client";
import { waitlist } from "@/lib/db/schema";

const Body = z.object({ email: z.string().trim().toLowerCase().max(254).pipe(z.email()) });

/** POST /api/waitlist { email } -> { ok: true }. Idempotent: a repeat signup is not an error. */
export async function POST(req: Request): Promise<Response> {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "invalid_email" }, { status: 400 });
  await db.insert(waitlist).values({ email: parsed.data.email }).onConflictDoNothing({ target: waitlist.email });
  return Response.json({ ok: true });
}
