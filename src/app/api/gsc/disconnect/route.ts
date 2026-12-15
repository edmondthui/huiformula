import { and, eq, ne, sql } from "drizzle-orm";
import { getSessionUser } from "@/lib/auth/auth";
import { decryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import { db } from "@/lib/db/client";
import { rejectUnlessJsonSameOrigin } from "@/lib/http/request";
import { gscConnections, sites } from "@/lib/db/schema";
import { GOOGLE_REVOKE_URL } from "@/lib/gsc/oauth";
import { clearGscData } from "@/lib/gsc/reset";

/** POST /api/gsc/disconnect { siteId } -> { ok: true }. Revokes the token best-effort, then deletes the row. 404 unless you own the site. 415/403 unless a same-origin JSON request. */
export async function POST(req: Request): Promise<Response> {
  const rejected = rejectUnlessJsonSameOrigin(req);
  if (rejected) return rejected;
  const user = await getSessionUser(req.headers);
  if (!user) return Response.json({ error: "unauthenticated" }, { status: 401 });

  const body = (await req.json().catch(() => null)) as { siteId?: unknown } | null;
  const siteId = typeof body?.siteId === "string" ? body.siteId : "";
  const [row] = /^[0-9a-f-]{36}$/i.test(siteId)
    ? await db
        .select({ id: gscConnections.id, siteId: gscConnections.siteId, refreshTokenEnc: gscConnections.refreshTokenEnc, googleEmail: gscConnections.googleEmail })
        .from(gscConnections)
        .innerJoin(sites, eq(sites.id, gscConnections.siteId))
        .where(and(eq(gscConnections.siteId, siteId), eq(sites.accountId, user.id)))
        .limit(1)
    : [];
  if (!row) return Response.json({ error: "not_found" }, { status: 404 });

  // Google's revoke kills the whole grant for this client + Google user (R12): only revoke when the
  // client is dedicated to GSC and no other site uses the same Google account.
  const [shared] = await db
    .select({ id: gscConnections.id })
    .from(gscConnections)
    .where(and(sql`lower(${gscConnections.googleEmail}) = ${row.googleEmail.toLowerCase()}`, ne(gscConnections.id, row.id)))
    .limit(1);
  if (process.env.GSC_GOOGLE_CLIENT_ID && !shared) {
    try {
      await fetch(GOOGLE_REVOKE_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: decryptSecret(row.refreshTokenEnc, SECRET_CONTEXT.gscRefreshToken(row.siteId)) }),
      });
    } catch {
      // Best effort: the row is deleted regardless.
    }
  }
  await db.transaction(async (tx) => {
    await tx.delete(gscConnections).where(eq(gscConnections.id, row.id));
    await clearGscData(tx, row.siteId);
  });
  return Response.json({ ok: true });
}
