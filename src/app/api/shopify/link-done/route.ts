import { SHOPIFY_PASS_COOKIE } from "@/lib/connectors/shopify-oauth";
import { isUuid } from "@/lib/connectors/shopify-links";
import { appBase, NOT_CONFIGURED, passCookieOptions, plain, seeOther } from "@/lib/connectors/shopify-routes";

/**
 * GET /api/shopify/link-done?site=<id>: where the link page sends a browser whose store is already
 * linked to this account. A page can't set cookies, so this clears the store pass, then goes to
 * that site's Settings (which checks ownership), or the dashboard for anything but a site id.
 * It reads no session and no database; the worst a forged link does is drop a pass the merchant
 * gets again by opening HUI from Apps in Shopify.
 */
export async function GET(req: Request): Promise<Response> {
  const base = appBase(req);
  if (!base) return plain(503, NOT_CONFIGURED);
  const site = new URL(req.url).searchParams.get("site") ?? "";
  const res = seeOther(isUuid(site) ? `/sites/${site}/settings` : "/dashboard", base);
  res.cookies.set(SHOPIFY_PASS_COOKIE, "", passCookieOptions(0));
  return res;
}
