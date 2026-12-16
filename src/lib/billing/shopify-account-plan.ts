/**
 * The account's plan through Shopify: one plan per account, the best tier among the stores linked
 * to its sites whose HUI charge in Shopify is active (the tier HUI last stored). Plans never add
 * up; any other paying store is a duplicate subscription.
 */
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, sites } from "@/lib/db/schema";
import { PLAN_RANK, type Interval, type PlanId } from "@/lib/billing/plans";
import { LIVE_SHOPIFY_LINK_C, liveShopifyLink } from "@/lib/connectors/shopify-links";

export interface ShopifyPayingStore {
  shopDomain: string;
  shopName: string | null;
  siteId: string;
  siteDomain: string;
  plan: PlanId;
  interval: Interval | null;
  /** Always false for a live store (a cancelled charge leaves a remainder instead). */
  cancelAtPeriodEnd: boolean;
  /** The active charge is a test charge (development stores only). */
  test: boolean;
  installedAt: Date;
}

/** Installation statuses whose plan counts: an uninstalled store gives nothing, whatever its billing status says. */
const PAYING_INSTALL_STATUSES = ["active", "error"] as const;

/** The stored tier; anything HUI doesn't know (or none) counts as Starter so a paying store is never locked out. */
export function storedShopifyTier(value: string | null): PlanId {
  return value !== null && Object.hasOwn(PLAN_RANK, value) ? (value as PlanId) : "starter";
}

/** Best first: highest tier, then the store installed first, then shop domain. */
export function byBestPlan(a: ShopifyPayingStore, b: ShopifyPayingStore): number {
  return (
    PLAN_RANK[b.plan] - PLAN_RANK[a.plan] ||
    a.installedAt.getTime() - b.installedAt.getTime() ||
    (a.shopDomain < b.shopDomain ? -1 : a.shopDomain > b.shopDomain ? 1 : 0)
  );
}

/** The account's paying stores (live link, installed, plan active in Shopify), best first. */
export async function shopifyPayingStores(db: Db, accountId: string): Promise<ShopifyPayingStore[]> {
  const rows = await db
    .select({
      shopDomain: shopifyInstallations.shopDomain,
      shopName: shopifyInstallations.shopName,
      siteId: sites.id,
      siteDomain: sites.domain,
      billingPlan: shopifyInstallations.billingPlan,
      interval: shopifyInstallations.billingInterval,
      test: shopifyInstallations.billingTest,
      installedAt: shopifyInstallations.installedAt,
    })
    .from(sites)
    .innerJoin(connections, eq(connections.siteId, sites.id))
    .innerJoin(shopifyInstallations, eq(shopifyInstallations.shopDomain, connections.shopDomain))
    .where(
      and(
        eq(sites.accountId, accountId),
        liveShopifyLink(),
        inArray(shopifyInstallations.status, [...PAYING_INSTALL_STATUSES]),
        eq(shopifyInstallations.billingStatus, "active"),
      ),
    );
  return rows
    .map(({ billingPlan, ...r }) => ({ ...r, plan: storedShopifyTier(billingPlan), cancelAtPeriodEnd: false }))
    .sort(byBestPlan);
}

/** The store whose plan is the account's (best first), and the rest (duplicate subscriptions); null when none pays. */
export async function getShopifyAccountPlan(db: Db, accountId: string): Promise<{ billing: ShopifyPayingStore; others: ShopifyPayingStore[] } | null> {
  const [billing, ...others] = await shopifyPayingStores(db, accountId);
  return billing ? { billing, others } : null;
}

/**
 * True (as SQL) when the account owning the row's site (`"sites"."account_id"`, so the query must
 * select from `sites`) has any site with a live Shopify link to an installed store whose HUI charge
 * in Shopify is active. For use inside other queries.
 */
export function accountShopifyPaidSql(): SQL {
  // Qualified by hand: in a single-table select Drizzle renders columns bare, which would bind inside the subquery.
  return sql`exists (select 1 from "sites" s2 inner join "connections" c on c.site_id = s2.id inner join "shopify_installations" i on i.shop_domain = c.shop_domain where s2.account_id = "sites"."account_id" and ${LIVE_SHOPIFY_LINK_C} and i.status in (${sql.join(
    PAYING_INSTALL_STATUSES.map((s) => sql`${s}`),
    sql`, `,
  )}) and i.billing_status = 'active')`;
}
