/**
 * What the two Shopify routes (`/api/shopify/install`, `/api/shopify/callback`) share: response
 * headers, cookie options and HUI's own address. Neither route reads a HUI session.
 */
import { NextResponse } from "next/server";
import {
  sealStorePass,
  SHOPIFY_PASS_COOKIE,
  SHOPIFY_PASS_TTL_SECONDS,
  SHOPIFY_STATE_COOKIE,
  SHOPIFY_STATE_PATH,
  SHOPIFY_STATE_TTL_SECONDS,
} from "./shopify-oauth";

export const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
export const SHOPIFY_LINK_PATH = "/shopify/link";
/** The store pass is read by the link page and its action, after a sign-in in between. */
export const SHOPIFY_PASS_PATH = "/";

const cookieBase = () => ({ httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax" as const });

export const passCookieOptions = (maxAge = SHOPIFY_PASS_TTL_SECONDS) => ({ ...cookieBase(), path: SHOPIFY_PASS_PATH, maxAge });
const stateCookieOptions = (maxAge = SHOPIFY_STATE_TTL_SECONDS) => ({ ...cookieBase(), path: SHOPIFY_STATE_PATH, maxAge });

export function cookieValue(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** HUI's own address: the configured one, else the request's (development). */
export const appBase = (req: Request) => process.env.BETTER_AUTH_URL || new URL(req.url).origin;

/** A plain-text answer that sets no cookie (bad or unsigned request, app not configured). */
export const plain = (status: number, text: string) =>
  new Response(text, { status, headers: { ...NO_STORE, "content-type": "text/plain; charset=utf-8" } });

/** 303 to `to` (absolute, or a path on HUI). */
export const seeOther = (to: string, base: string) => NextResponse.redirect(new URL(to, base), { status: 303, headers: NO_STORE });

export function setStateCookie(res: NextResponse, cookie: string): void {
  res.cookies.set(SHOPIFY_STATE_COOKIE, cookie, stateCookieOptions());
}
export function clearStateCookie(res: NextResponse): void {
  res.cookies.set(SHOPIFY_STATE_COOKIE, "", stateCookieOptions(0));
}
export function setStorePass(res: NextResponse, shop: string, installedAt: Date): void {
  res.cookies.set(SHOPIFY_PASS_COOKIE, sealStorePass({ shop, installedAt: installedAt.getTime() }), passCookieOptions());
}
