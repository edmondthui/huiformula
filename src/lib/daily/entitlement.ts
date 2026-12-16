import { eq, inArray, sql } from "drizzle-orm";
import { isBetaUser } from "@/lib/beta";
import { ACCESS_STATUSES } from "@/lib/billing/entitlement";
import { accountShopifyPaidSql } from "@/lib/billing/shopify-account-plan";
import type { Db } from "@/lib/db/client";
import { sites, subscriptions, user } from "@/lib/db/schema";

/**
 * Whether a site may get daily runs: the owner switched them on, the site is not paused (over the plan's
 * site limit), and the owner's account has paid access: a paying linked Shopify store on any of its
 * sites, a live subscription, or the verified beta list (same rule as getAccountEntitlement). One query: it runs once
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
      shopifyPaid: sql<boolean>`${accountShopifyPaidSql()}`,
    })
    .from(sites)
    .leftJoin(user, eq(user.id, sites.accountId))
    .where(eq(sites.id, siteId));
  if (!row || row.dailyEnabled !== true || row.pausedAt !== null) return false;
  if (row.hasSubscription || row.shopifyPaid) return true;
  return row.email !== null && row.emailVerified === true && isBetaUser(row.email);
}
