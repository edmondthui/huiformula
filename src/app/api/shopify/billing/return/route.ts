import { and, eq } from "drizzle-orm";
import { getSessionUser } from "@/lib/auth/auth";
import { sendOverlapAlert, settleBillingOverlap } from "@/lib/billing/overlap";
import { refreshShopifyBilling } from "@/lib/billing/shopify-billing";
import { getStripe, isBillingConfigured } from "@/lib/billing/stripe";
import { liveShopifyLink } from "@/lib/connectors/shopify-links";
import { normalizeShop } from "@/lib/connectors/shopify-oauth";
import { appBase, NOT_CONFIGURED, plain, seeOther, SHOPIFY_LINK_PATH } from "@/lib/connectors/shopify-routes";
import { db } from "@/lib/db/client";
import { connections, shopifyInstallations, sites } from "@/lib/db/schema";
import { enqueueAuditRunFromWeb, getDailyTokenCap } from "@/lib/free-audit/enqueue";

/**
 * GET /api/shopify/billing/return: the `returnUrl` of every charge HUI creates
 * (`?shop=<shop>`), where Shopify sends the merchant after they approved or declined it on
 * Shopify's page.
 *
 * It is only a signal to read again, and trusts no parameter: only `shop` is read (normalized and
 * checked as a myshopify domain before any database read); `charge_id` and anything else are
 * ignored. A store HUI isn't installed in (or removed from) goes to the dashboard without a
 * request. Otherwise HUI reads the store's charge from the Admin API with the store's own token
 * (`refreshShopifyBilling` with `maxAgeMs: 0`) and stores only that answer; a newly paid site's
 * first audit starts right away. Whoever calls this link, however often or concurrently, HUI asks
 * about one store at most once per `SHOPIFY_BILLING_MIN_GAP_MS` (the attempt is claimed atomically
 * before the request; a failed attempt uses up its slot too). A failed read keeps the stored answer.
 *
 * When billing is configured, the account's card plan is then settled against its Shopify charge
 * (`settleBillingOverlap`, best effort): a card plan on the same tier or below is set to end at its
 * period end.
 *
 * Then: the signed-in owner of the account the store is linked to goes to the billing page; anyone
 * else to the link page, which forwards a signed-in owner to the store's site. Nothing about the
 * store is in the response and no cookie is set. Logs carry the error's name and the shop only.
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
    console.error(`shopify billing return: plan check failed (${err instanceof Error ? err.name : "unknown error"}) for ${shop}`);
  }

  const owner = await linkedAccount(shop);
  if (owner && isBillingConfigured()) {
    // Best effort: a Shopify charge at or above a card plan ends the card plan at its period end.
    // The nightly sweep settles anything missed here; the redirect never depends on it.
    try {
      await settleBillingOverlap(db, owner, { stripe: getStripe(), alert: sendOverlapAlert });
    } catch (err) {
      console.error(`shopify billing return: card plan check failed (${err instanceof Error ? err.name : "unknown error"}) for ${shop}`);
    }
  }

  let signedIn: { id: string } | null = null;
  try {
    signedIn = await getSessionUser(req.headers);
  } catch (err) {
    console.error(`shopify billing return: session read failed (${err instanceof Error ? err.name : "unknown error"}) for ${shop}`);
  }
  if (owner && signedIn && signedIn.id === owner) return seeOther("/dashboard/billing?plan=checked", base);
  return seeOther(`${SHOPIFY_LINK_PATH}?plan=checked`, base);
}

/** The account the store is live-linked to; null when none. */
async function linkedAccount(shop: string): Promise<string | null> {
  const [row] = await db
    .select({ accountId: sites.accountId })
    .from(connections)
    .innerJoin(sites, eq(sites.id, connections.siteId))
    .where(and(eq(connections.shopDomain, shop), liveShopifyLink()))
    .limit(1);
  return row?.accountId ?? null;
}
