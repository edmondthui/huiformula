import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/auth";
import { getSiteEntitlement, hasPaidAccess } from "@/lib/billing/entitlement";
import { PAUSED_SITE_LABEL } from "@/lib/billing/plans";
import { connectWordPress, keepAllowedAutoTypes, revokeAppPassword } from "@/lib/connectors/connections";
import {
  EXPIRED_MESSAGE,
  openWpAuthState,
  UNUSED_PASSWORD_NOTE,
  WP_AUTH_COOKIE,
  WP_AUTH_COOKIE_PATH,
  WP_ERROR_COOKIE,
  WP_ERROR_TTL_SECONDS,
} from "@/lib/connectors/wp-authorize";
import { getOwnedSite } from "@/lib/dashboard/owned-site";
import { db } from "@/lib/db/client";
import { safeEqual } from "@/lib/gsc/oauth";

const MAX_FIELD = 300;
const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

function cookieValue(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/**
 * GET /api/wp/callback: WordPress's "Approve HUI" screen sends the owner here with
 * `site_url`, `user_login` and `password` (or `success=false` when they declined). Connects
 * through `connectWordPress`, which checks and encrypts. Every outcome is a redirect to an
 * address without the query string (the password must not stay in the address bar or
 * history); the state cookie is always cleared; the password is never logged or returned.
 * A password HUI was given but can't use is revoked in WordPress; one it keeps is replaced by a
 * fresh Application Password and deleted, so the one that passed through the URL stops working.
 */
export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const base = process.env.BETTER_AUTH_URL || url.origin;
  const secure = process.env.NODE_ENV === "production";
  const go = (to: string, flash?: { path: string; error: string }): Response => {
    const res = NextResponse.redirect(new URL(to, base), { status: 303, headers: NO_STORE });
    res.cookies.set(WP_AUTH_COOKIE, "", { httpOnly: true, secure, sameSite: "lax", path: WP_AUTH_COOKIE_PATH, maxAge: 0 });
    if (flash) {
      res.cookies.set(WP_ERROR_COOKIE, flash.error.slice(0, MAX_FIELD), {
        httpOnly: true,
        secure,
        sameSite: "lax",
        path: flash.path,
        maxAge: WP_ERROR_TTL_SECONDS,
      });
    }
    return res;
  };

  const user = await getSessionUser(req.headers);
  const state = openWpAuthState(cookieValue(req, WP_AUTH_COOKIE));
  const wpUser = url.searchParams.get("user_login") ?? "";
  const appPassword = url.searchParams.get("password") ?? "";
  const gotPassword = appPassword !== "";

  if (!user) {
    const next = state ? `/sites/${state.siteId}/settings` : "/dashboard";
    return go(`/sign-in?next=${encodeURIComponent(next)}`);
  }
  const site = state && state.accountId === user.id ? await getOwnedSite(db, state.siteId, user.id) : null;
  if (!state || !site) return go("/dashboard");

  const settings = `/sites/${site.id}/settings`;
  const done = (result: string, error?: string) => go(`${settings}?wp=${result}`, error ? { path: settings, error } : undefined);

  if (!safeEqual(url.searchParams.get("state") ?? "", state.nonce)) {
    return done("expired", EXPIRED_MESSAGE + (gotPassword ? UNUSED_PASSWORD_NOTE : ""));
  }
  if (url.searchParams.get("success") === "false") return done("rejected");
  if (!wpUser || !gotPassword || wpUser.length > MAX_FIELD || appPassword.length > MAX_FIELD) {
    return done("failed", "WordPress didn't send HUI a password. Press Connect WordPress again.");
  }

  // HUI can't keep this password: take it back out of WordPress, or tell the owner to.
  const refuse = async (error: string) => {
    const revoked = await revokeAppPassword(state.wpUrl, wpUser, appPassword);
    return done("failed", error + (revoked ? "" : UNUSED_PASSWORD_NOTE));
  };
  if (!hasPaidAccess(await getSiteEntitlement(db, user, site.id))) return refuse("WordPress connections are part of a paid plan.");
  if (site.pausedAt) return refuse(`${PAUSED_SITE_LABEL}. Connect WordPress once your plan allows this site again.`);

  // The password came in this URL (and may be in access logs): connect swaps it for a fresh one.
  const result = await connectWordPress(db, site.id, { wpUrl: state.wpUrl, wpUser, appPassword, rotate: true });
  if (!result.ok) return refuse(result.error);
  await keepAllowedAutoTypes(db, site.id);
  return done("connected");
}
