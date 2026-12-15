import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/auth";
import { sanitizeError } from "@/lib/ai/providers";
import { encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import { db } from "@/lib/db/client";
import { gscConnections, sites } from "@/lib/db/schema";
import {
  emailFromIdToken,
  GOOGLE_TOKEN_URL,
  GSC_READ_SCOPE,
  GSC_SITES_URL,
  GSC_STATE_COOKIE,
  gscClient,
  gscRedirectUri,
  isGscBetaUser,
  pickProperty,
  safeEqual,
  verifyState,
} from "@/lib/gsc/oauth";
import { clearGscData } from "@/lib/gsc/reset";

type TokenResponse = { scope?: string; access_token?: string; refresh_token?: string; id_token?: string };

function cookieValue(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** GET /api/gsc/callback -> stores the encrypted refresh token and redirects to the site page. Tokens never leave the server. */
export async function GET(req: Request): Promise<Response> {
  const user = await getSessionUser(req.headers);
  if (!user) return Response.json({ error: "unauthenticated" }, { status: 401 });

  const url = new URL(req.url);
  const state = verifyState(cookieValue(req, GSC_STATE_COOKIE));
  const given = url.searchParams.get("state") ?? "";
  if (!state || !safeEqual(given, state.nonce) || state.accountId !== user.id) {
    return Response.json({ error: "invalid_state" }, { status: 400 });
  }

  const [site] = await db
    .select()
    .from(sites)
    .where(and(eq(sites.id, state.siteId), eq(sites.accountId, user.id)))
    .limit(1);
  if (!site) return Response.json({ error: "not_found" }, { status: 404 });

  const done = (result: string): Response => {
    const base = process.env.BETTER_AUTH_URL || url.origin;
    const res = NextResponse.redirect(new URL(`/sites/${site.id}/settings?gsc=${result}`, base));
    res.cookies.set(GSC_STATE_COOKIE, "", { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/api/gsc", maxAge: 0 });
    return res;
  };

  const code = url.searchParams.get("code");
  const client = gscClient();
  if (url.searchParams.get("error") || !code || !client || !isGscBetaUser(user.email)) return done("error");

  let tokens: TokenResponse;
  try {
    const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: client.clientId,
        client_secret: client.clientSecret,
        redirect_uri: gscRedirectUri(),
        grant_type: "authorization_code",
      }),
    });
    if (!tokenRes.ok) return done("error");
    tokens = (await tokenRes.json()) as TokenResponse;
  } catch (err) {
    console.warn("gsc token exchange failed:", sanitizeError(err instanceof Error ? err.message : "unknown", [code, client.clientSecret]));
    return done("error");
  }

  // Granular consent lets the user untick Search Console access; such a token is useless to us.
  if (!(tokens.scope ?? "").split(/\s+/).includes(GSC_READ_SCOPE)) return done("scope_denied");

  const googleEmail = emailFromIdToken(tokens.id_token)?.toLowerCase() ?? null;
  if (!tokens.refresh_token || !tokens.access_token || !googleEmail) return done("error");

  let property: string | null = null;
  try {
    const sitesRes = await fetch(GSC_SITES_URL, { headers: { authorization: `Bearer ${tokens.access_token}` } });
    if (sitesRes.ok) {
      const body = (await sitesRes.json()) as { siteEntry?: { siteUrl: string; permissionLevel: string }[] };
      property = pickProperty(site.domain, new URL(site.url).origin, body.siteEntry ?? []);
    }
  } catch {
    // Property stays null: the site page asks the owner to pick one.
  }

  const refreshTokenEnc = encryptSecret(tokens.refresh_token, SECRET_CONTEXT.gscRefreshToken(site.id));
  await db.transaction(async (tx) => {
    const [prev] = await tx.select({ property: gscConnections.property }).from(gscConnections).where(eq(gscConnections.siteId, site.id)).limit(1);
    await tx
      .insert(gscConnections)
      .values({ siteId: site.id, accountId: user.id, googleEmail, property, refreshTokenEnc })
      .onConflictDoUpdate({
        target: gscConnections.siteId,
        set: { accountId: user.id, googleEmail, property, refreshTokenEnc, status: "active", lastError: null, connectedAt: new Date(), revokedNotifiedAt: null },
      });
    // A different property (or a different Google account behind it) must not inherit the old one's numbers.
    if (!prev || prev.property !== property) await clearGscData(tx, site.id);
  });

  return done(property ? "connected" : "no_property");
}
