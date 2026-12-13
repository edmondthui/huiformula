import { eq } from "drizzle-orm";
import { isAccountBeta } from "@/lib/beta";
import type { Db } from "@/lib/db/client";
import { sites } from "@/lib/db/schema";

/** Whether a site may get daily runs: the owner switched them on AND the owner is on the beta list (cost guard). Plan 2 swaps in a subscription and site-limit check. */
export async function isSiteEntitled(db: Db, siteId: string): Promise<boolean> {
  const [site] = await db.select({ dailyEnabled: sites.dailyEnabled, accountId: sites.accountId }).from(sites).where(eq(sites.id, siteId));
  if (site?.dailyEnabled !== true) return false;
  return isAccountBeta(db, site.accountId);
}
