import { eq } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { gscDailyTotals, gscWindows } from "@/lib/db/schema";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Drops a site's stored Search Console data. Called when its property changes or it is disconnected, so two properties' numbers are never mixed. */
export async function clearGscData(tx: Tx | Db, siteId: string): Promise<void> {
  await tx.delete(gscDailyTotals).where(eq(gscDailyTotals.siteId, siteId));
  await tx.delete(gscWindows).where(eq(gscWindows.siteId, siteId));
}
