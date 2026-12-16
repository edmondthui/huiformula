import { eq, inArray, sql } from "drizzle-orm";
import { isBetaUser } from "@/lib/beta";
import { ACCESS_STATUSES, shopifyPlanActiveSql } from "@/lib/billing/entitlement";
import type { Db } from "@/lib/db/client";
import { sites, subscriptions, user } from "@/lib/db/schema";

/**
 * Whether a site may get daily runs: the owner switched them on, the site is not paused (over the plan's
 * site limit), and the site has paid access: its store's Shopify plan is active, or the owner has a live
 * subscription or is on the verified beta list (same rule as getSiteEntitlement). One query: it runs once
 * per site in the hourly dispatcher.
 */
export async function isSiteEntitled(db: Db, siteId: string): Promise<boolean> {
  const [row] = await db
    .select({
      dailyEnabled: sites.dailyEnabled,
      pausedAt: sites.pausedAt,
      email: user.email,
      emailVerified: user.emailVerified,
      hasSubscription: sql<boolean>`exists (select 1 from ${subscriptions} where ${subscriptions.accountId} = ${sites.accountId} and ${inArray(subscriptions.status, [...ACCESS_STATUSES])})`,
      shopifyPaid: sql<boolean>`${shopifyPlanActiveSql(sites.id)}`,
    })
    .from(sites)
    .leftJoin(user, eq(user.id, sites.accountId))
    .where(eq(sites.id, siteId));
  if (!row || row.dailyEnabled !== true || row.pausedAt !== null) return false;
  if (row.hasSubscription || row.shopifyPaid) return true;
  return row.email !== null && row.emailVerified === true && isBetaUser(row.email);
}
