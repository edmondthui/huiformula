import { eq } from "drizzle-orm";
import { refreshShopifyBilling } from "@/lib/billing/shopify-billing";
import { normalizeShop } from "@/lib/connectors/shopify-oauth";
import { appBase, NOT_CONFIGURED, plain, seeOther, SHOPIFY_LINK_PATH } from "@/lib/connectors/shopify-routes";
import { db } from "@/lib/db/client";
import { shopifyInstallations } from "@/lib/db/schema";
import { enqueueAuditRunFromWeb, getDailyTokenCap } from "@/lib/free-audit/enqueue";

/**
 * GET /api/shopify/billing/return: the welcome link set on every HUI plan in Shopify, where
 * Shopify sends the merchant after they chose a plan.
 *
 * It trusts no parameter: only `shop` is read (normalized and checked as a myshopify domain
 * before any database read), and `plan_handle` / `charge_id` are ignored. A store HUI isn't
 * installed in (or removed from) goes to the dashboard. Otherwise the Partner API is asked
 * (`refreshShopifyBilling` with `maxAgeMs: 0`) and only its answer is stored; a newly paid site's
 * first audit starts right away. Whoever calls this link, however often or concurrently, HUI asks
 * the Partner API about one store at most once per `SHOPIFY_BILLING_MIN_GAP_MS`: the attempt is
 * claimed atomically before the request, and a failed attempt uses up its slot too. Inside the gap
 * the stored answer stands. A Partner API failure keeps the stored answer. Then the link page,
 * which forwards a signed-in owner to the store's site.
 *
 * No session is read, no cookie is set, and nothing about the store is in the response. Logs
 * carry the error's name and the shop only.
 */
export async function GET(req: Request): Promise<Response> {
  const base = appBase(req);
  if (!base) return plain(503, NOT_CONFIGURED);
  const shop = normalizeShop(new URL(req.url).searchParams.get("shop"));
  if (!shop) return seeOther("/dashboard", base);
  const [install] = await db
    .select({ status: shopifyInstallations.status })
    .from(shopifyInstallations)
    .where(eq(shopifyInstallations.shopDomain, shop));
  if (!install || install.status === "uninstalled") return seeOther("/dashboard", base);

  try {
    await refreshShopifyBilling(db, shop, {
      maxAgeMs: 0,
      startAudit: { dailyTokenCap: getDailyTokenCap(), enqueue: enqueueAuditRunFromWeb },
    });
  } catch (err) {
    console.error(`shopify welcome link: plan check failed (${err instanceof Error ? err.name : "unknown error"}) for ${shop}`);
  }
  return seeOther(`${SHOPIFY_LINK_PATH}?plan=checked`, base);
}
