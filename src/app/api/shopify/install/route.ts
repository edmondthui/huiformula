import { installationWorks } from "@/lib/connectors/shopify-installation";
import {
  buildShopifyAuthorizeUrl,
  isFreshShopifyTimestamp,
  normalizeShop,
  sealShopifyState,
  shopifyApp,
  shopifyRedirectUri,
  verifyQueryHmac,
} from "@/lib/connectors/shopify-oauth";
import { appBase, NOT_CONFIGURED, plain, seeOther, setStateCookie, setStorePass, SHOPIFY_LINK_PATH } from "@/lib/connectors/shopify-routes";
import { db } from "@/lib/db/client";

/**
 * GET /api/shopify/install: the app's App URL. Shopify opens it, signed, when the merchant installs
 * or opens HUI from Apps. Nothing happens before the signature, the timestamp (5 minutes) and the
 * shop domain check out; a bad request is 400 with no cookie.
 *
 * A store whose token works gets a store pass and goes to the link page (no new OAuth round: a new
 * grant would retire the token a worker may be using). Any other store (never installed, removed,
 * token rejected) goes straight to Shopify's authorize page with a sealed state cookie.
 * No HUI session is read and no HTML is returned.
 */
export async function GET(req: Request): Promise<Response> {
  const app = shopifyApp();
  if (!app) return plain(503, "HUI for Shopify isn't available right now.");
  const params = new URL(req.url).searchParams;
  const shop = normalizeShop(params.get("shop"));
  if (!verifyQueryHmac(params, app.clientSecret) || !isFreshShopifyTimestamp(params.get("timestamp"), new Date()) || !shop) {
    return plain(400, "This request didn't come from Shopify.");
  }
  const base = appBase(req);
  if (!base) return plain(503, NOT_CONFIGURED);

  const { works, installedAt } = await installationWorks(db, shop);
  if (works && installedAt) {
    const res = seeOther(SHOPIFY_LINK_PATH, base);
    setStorePass(res, shop, installedAt);
    return res;
  }

  const { cookie, nonce } = sealShopifyState(shop);
  const res = seeOther(buildShopifyAuthorizeUrl(shop, app.clientId, shopifyRedirectUri(base), nonce), base);
  setStateCookie(res, cookie);
  return res;
}
