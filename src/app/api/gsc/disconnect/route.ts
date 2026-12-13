import { and, eq } from "drizzle-orm";
import { getSessionUser } from "@/lib/auth/auth";
import { decryptSecret } from "@/lib/crypto/secrets";
import { db } from "@/lib/db/client";
import { gscConnections, sites } from "@/lib/db/schema";
import { GOOGLE_REVOKE_URL } from "@/lib/gsc/oauth";

/** POST /api/gsc/disconnect { siteId } -> { ok: true }. Revokes the token best-effort, then deletes the row. 404 unless you own the site. */
export async function POST(req: Request): Promise<Response> {
  const user = await getSessionUser(req.headers);
  if (!user) return Response.json({ error: "unauthenticated" }, { status: 401 });

  const body = (await req.json().catch(() => null)) as { siteId?: unknown } | null;
  const siteId = typeof body?.siteId === "string" ? body.siteId : "";
  const [row] = /^[0-9a-f-]{36}$/i.test(siteId)
    ? await db
        .select({ id: gscConnections.id, refreshTokenEnc: gscConnections.refreshTokenEnc })
        .from(gscConnections)
        .innerJoin(sites, eq(sites.id, gscConnections.siteId))
        .where(and(eq(gscConnections.siteId, siteId), eq(sites.accountId, user.id)))
        .limit(1)
    : [];
  if (!row) return Response.json({ error: "not_found" }, { status: 404 });

  try {
    await fetch(GOOGLE_REVOKE_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: decryptSecret(row.refreshTokenEnc) }),
    });
  } catch {
    // Best effort: the row is deleted regardless.
  }
  await db.delete(gscConnections).where(eq(gscConnections.id, row.id));
  return Response.json({ ok: true });
}
