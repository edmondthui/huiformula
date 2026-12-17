/**
 * What a "live Shopify link" is, in one place: a site's Shopify connection row that isn't
 * `disconnected` (working or broken). A live link is what makes a store's plan the account's
 * (with an active charge), and what only one site may hold per store (`connections_shop_uq`).
 */
import { and, asc, eq, ne, sql, type SQL } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, sites } from "@/lib/db/schema";

/** A live Shopify link, as a condition on `connections` (for Drizzle queries that select from it or join it). */
export function liveShopifyLink(): SQL {
  return and(eq(connections.platform, "shopify"), ne(connections.status, "disconnected"))!;
}

/** The same rule on a `connections` row aliased `c`, for raw subqueries. */
export const LIVE_SHOPIFY_LINK_C = sql.raw(`c.platform = 'shopify' and c.status <> 'disconnected'`);

/** A site id as Postgres stores it; anything else matches no row and is never sent in a query. */
export const isUuid = (id: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

export interface ShopifyLinkedSite {
  id: string;
  domain: string;
  shopDomain: string | null;
  /**
   * The store's HUI charge as last checked counts: the store is installed (`active` or `error`) and
   * its charge is `active` (the rule of `shopifyPayingStores`). For display only: an uninstalled
   * store's stale billing status never counts.
   */
  planActive: boolean;
}

/** The account's sites with a live Shopify link, oldest first, each with its store's plan state. */
export async function shopifyLinkedSites(db: Db, accountId: string): Promise<ShopifyLinkedSite[]> {
  const rows = await db
    .select({ id: sites.id, domain: sites.domain, shopDomain: connections.shopDomain, billingStatus: shopifyInstallations.billingStatus, installStatus: shopifyInstallations.status })
    .from(sites)
    .innerJoin(connections, eq(connections.siteId, sites.id))
    .leftJoin(shopifyInstallations, eq(shopifyInstallations.shopDomain, connections.shopDomain))
    .where(and(eq(sites.accountId, accountId), liveShopifyLink()))
    .orderBy(asc(sites.createdAt), asc(sites.id));
  return rows.map((r) => ({ id: r.id, domain: r.domain, shopDomain: r.shopDomain, planActive: r.billingStatus === "active" && (r.installStatus === "active" || r.installStatus === "error") }));
}
