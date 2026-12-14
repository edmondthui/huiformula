import { and, eq } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { sites } from "@/lib/db/schema";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface OwnedSite {
  id: string;
  domain: string;
  url: string;
  timezone: string;
  dailyHour: number;
  dailyEnabled: boolean;
  /** Set while the site is over the plan's site limit: no daily runs, no loop changes. */
  pausedAt: Date | null;
}

/** The site when `accountId` owns it; null for a malformed id, a missing site or another account's site (callers answer 404). */
export async function getOwnedSite(db: Db, siteId: string, accountId: string): Promise<OwnedSite | null> {
  if (!UUID.test(siteId)) return null;
  const [row] = await db
    .select({ id: sites.id, domain: sites.domain, url: sites.url, timezone: sites.timezone, dailyHour: sites.dailyHour, dailyEnabled: sites.dailyEnabled, pausedAt: sites.pausedAt })
    .from(sites)
    .where(and(eq(sites.id, siteId), eq(sites.accountId, accountId)));
  return row ?? null;
}
