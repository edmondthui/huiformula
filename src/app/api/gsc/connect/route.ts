import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/auth";
import { db } from "@/lib/db/client";
import { sites } from "@/lib/db/schema";
import { buildAuthUrl, GSC_STATE_COOKIE, GSC_STATE_TTL_SECONDS, gscClient, isGscBetaUser, signState } from "@/lib/gsc/oauth";

/** GET /api/gsc/connect?siteId= -> 302 to Google consent. 401 signed out, 404 unless you own the site, 403 outside the beta. */
export async function GET(req: Request): Promise<Response> {
  const user = await getSessionUser(req.headers);
  if (!user) return Response.json({ error: "unauthenticated" }, { status: 401 });

  const siteId = new URL(req.url).searchParams.get("siteId") ?? "";
  const [site] = /^[0-9a-f-]{36}$/i.test(siteId)
    ? await db.select({ id: sites.id }).from(sites).where(and(eq(sites.id, siteId), eq(sites.accountId, user.id))).limit(1)
    : [];
  if (!site) return Response.json({ error: "not_found" }, { status: 404 });
  if (!isGscBetaUser(user.email)) return Response.json({ error: "coming_soon" }, { status: 403 });
  if (!gscClient()) return Response.json({ error: "not_configured" }, { status: 503 });

  const { cookie, nonce } = signState(site.id, user.id);
  const res = NextResponse.redirect(buildAuthUrl({ siteId: site.id, state: nonce }));
  res.cookies.set(GSC_STATE_COOKIE, cookie, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/api/gsc",
    maxAge: GSC_STATE_TTL_SECONDS,
  });
  return res;
}
