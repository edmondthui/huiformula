/**
 * Where an account's plan choice goes (spec D2, D10, D12): Stripe Checkout or a Shopify charge
 * HUI creates in one of the account's stores. Read from the database only: nothing posted by the
 * browser takes part.
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, sites } from "@/lib/db/schema";
import { liveShopifyLink } from "@/lib/connectors/shopify-links";
import { currentAccessSubscription } from "./entitlement";
import { getShopifyAccountPlan } from "./shopify-account-plan";

export type PlanRoute =
  | { via: "stripe" }
  | { via: "shopify"; stores: { shopDomain: string; shopName: string | null }[]; billingShop: string | null; hasStripe: boolean };

/** Installation statuses of a store HUI is installed in (a broken token still counts; an uninstall never does). */
const INSTALLED_STATUSES = ["active", "error"] as const;

/** The installed stores live-linked to the account's sites, the one linked first first. */
async function linkedStores(db: Db, accountId: string): Promise<{ shopDomain: string; shopName: string | null }[]> {
  const rows = await db
    .select({ shopDomain: shopifyInstallations.shopDomain, shopName: shopifyInstallations.shopName })
    .from(sites)
    .innerJoin(connections, eq(connections.siteId, sites.id))
    .innerJoin(shopifyInstallations, eq(shopifyInstallations.shopDomain, connections.shopDomain))
    .where(and(eq(sites.accountId, accountId), liveShopifyLink(), inArray(shopifyInstallations.status, [...INSTALLED_STATUSES])))
    .orderBy(asc(connections.createdAt), asc(shopifyInstallations.shopDomain));
  return rows;
}

/**
 * Shopify when the account has a plan through Shopify (a store's charge or a remainder), or an
 * installed, live-linked store and no Stripe access subscription, or a Stripe access subscription
 * and such a store when the caller asks to move the plan to Shopify (`move`, spec D2). Otherwise
 * Stripe. `stores` are the installed, linked stores (the one linked first first); `billingShop` is
 * the account's billing store (the best live store with an active charge), else the store of the
 * account's remainder (paid time left after a cancel) while it is still installed and linked, else null.
 * A test charge ties the account to nothing (ruling R22): its store is `billingShop` only when the
 * test charge is the account's plan and no other store is linked; with others the owner picks one.
 */
export async function planRoute(db: Db, accountId: string, opts: { move?: boolean } = {}): Promise<PlanRoute> {
  const [shopifyPlan, stores, stripeSub] = await Promise.all([
    getShopifyAccountPlan(db, accountId),
    linkedStores(db, accountId),
    currentAccessSubscription(db, accountId),
  ]);
  const hasStripe = stripeSub !== null;
  const shopify = shopifyPlan !== null || (stores.length > 0 && (!hasStripe || opts.move === true));
  if (!shopify) return { via: "stripe" };
  const entries = shopifyPlan ? [shopifyPlan.billing, ...shopifyPlan.others] : [];
  // The best live store; else, for an account on paid time left, that remainder's store while it is still installed and linked.
  const live = entries.find((s) => s.source === "store" && (!s.test || stores.length === 1))?.shopDomain;
  const kept = shopifyPlan?.billing.source === "remainder" ? shopifyPlan.billing.shopDomain : null;
  const billingShop = live ?? (kept && stores.some((s) => s.shopDomain === kept) ? kept : null);
  return { via: "shopify", stores, billingShop, hasStripe };
}
