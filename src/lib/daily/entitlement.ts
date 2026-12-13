import { eq } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { sites } from "@/lib/db/schema";

/** Whether a site may get daily runs. For now: the owner switched them on. Plan 2 swaps in a subscription and site-limit check. */
export async function isSiteEntitled(db: Db, siteId: string): Promise<boolean> {
  const [site] = await db.select({ dailyEnabled: sites.dailyEnabled }).from(sites).where(eq(sites.id, siteId));
  return site?.dailyEnabled === true;
}
