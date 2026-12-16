import { safeEqual } from "@/lib/gsc/oauth";
import { saveInstallation } from "@/lib/connectors/shopify-installation";
import {
  exchangeShopifyCode,
  isFreshShopifyTimestamp,
  normalizeShop,
  openShopifyState,
  SHOPIFY_STATE_COOKIE,
  shopifyApp,
  verifyQueryHmac,
  type ShopifyTokens,
} from "@/lib/connectors/shopify-oauth";
import { appBase, clearStateCookie, cookieValue, NOT_CONFIGURED, plain, seeOther, setStorePass, SHOPIFY_LINK_PATH } from "@/lib/connectors/shopify-routes";
import { db } from "@/lib/db/client";

const MAX_CODE = 300;

/**
 * GET /api/shopify/callback: Shopify sends the merchant back here after they approved HUI. In
 * order: the query signature, timestamp and shop domain; the state cookie and its nonce; the shop
 * the state was issued for. Only then is the code exchanged for tokens and the installation
 * stored (`saveInstallation` refuses a grant missing a scope). Success: a store pass and the link
 * page. Anything else: the link page with a fixed problem flag and no pass.
 *
 * The state cookie is cleared on every outcome of a request that passed the signature, timestamp
 * and shop checks (an unsigned or replayed one leaves it alone). The code, the signature and the tokens are never
 * logged or put in a redirect; logs carry an error's name and the shop only. No HUI session is read.
 */
export async function GET(req: Request): Promise<Response> {
  const base = appBase(req);
  if (!base) return plain(503, NOT_CONFIGURED);
  const done = (problem?: "expired" | "failed", pass?: { shop: string; installedAt: Date }, keepState = false) => {
    const res = seeOther(problem ? `${SHOPIFY_LINK_PATH}?problem=${problem}` : SHOPIFY_LINK_PATH, base);
    if (!keepState) clearStateCookie(res);
    if (pass) setStorePass(res, pass.shop, pass.installedAt);
    return res;
  };

  const app = shopifyApp();
  if (!app) return done("failed", undefined, true);
  const params = new URL(req.url).searchParams;
  const shop = normalizeShop(params.get("shop"));
  // A request Shopify didn't sign just now (anyone's link, or a replay) leaves the state cookie
  // alone, so it can't cut short an install in progress in this browser.
  if (!verifyQueryHmac(params, app.clientSecret) || !isFreshShopifyTimestamp(params.get("timestamp"), new Date()) || !shop) {
    return done("failed", undefined, true);
  }
  const state = openShopifyState(cookieValue(req, SHOPIFY_STATE_COOKIE));
  if (!state || !safeEqual(params.get("state") ?? "", state.nonce)) return done("expired");
  if (shop !== state.shop) return done("failed");
  const code = params.get("code") ?? "";
  if (!code || code.length > MAX_CODE) return done("failed");

  let tokens: ShopifyTokens;
  try {
    tokens = await exchangeShopifyCode(shop, code, app);
  } catch (err) {
    console.error(`shopify callback: code exchange failed (${err instanceof Error ? err.name : "unknown error"}) for ${shop}`);
    return done("failed");
  }
  let saved: Awaited<ReturnType<typeof saveInstallation>>;
  try {
    saved = await saveInstallation(db, { shop, tokens, appId: app.clientId });
  } catch (err) {
    console.error(`shopify callback: saving the installation failed (${err instanceof Error ? err.name : "unknown error"}) for ${shop}`);
    return done("failed");
  }
  if (!saved.ok) {
    console.error(`shopify callback: installation refused for ${shop}`);
    return done("failed");
  }
  return done(undefined, { shop, installedAt: saved.installedAt });
}
