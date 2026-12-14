import { eq } from "drizzle-orm";
import { getAccountEntitlementById, hasPaidAccess } from "@/lib/billing/entitlement";
import type { Db } from "@/lib/db/client";
import { sites } from "@/lib/db/schema";

/** Whether a site may get daily runs: the owner switched them on, the site is not paused (over the plan's site limit), and the owner has paid access (subscription or beta). */
export async function isSiteEntitled(db: Db, siteId: string): Promise<boolean> {
  const [site] = await db.select({ dailyEnabled: sites.dailyEnabled, accountId: sites.accountId, pausedAt: sites.pausedAt }).from(sites).where(eq(sites.id, siteId));
  if (site?.dailyEnabled !== true || site.pausedAt !== null) return false;
  return hasPaidAccess(await getAccountEntitlementById(db, site.accountId));
}
