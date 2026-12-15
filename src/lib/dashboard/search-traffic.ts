import { and, asc, eq, min } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { gscDailyTotals, runs } from "@/lib/db/schema";

export interface SearchTrafficPoint {
  date: string;
  clicks: number;
  impressions: number;
}

export interface SearchTraffic {
  /** Every stored day, oldest first (Search Console totals are kept for up to 480 days). */
  points: SearchTrafficPoint[];
  /** Local date of the site's first successful daily check: the day HUI started working on it. Null until then. */
  huiSince: string | null;
}

/** Search Console clicks and impressions for the site's chart, and the day HUI turned on. */
export async function searchTrafficFor(db: Db, siteId: string): Promise<SearchTraffic> {
  const [points, [first]] = await Promise.all([
    db
      .select({ date: gscDailyTotals.date, clicks: gscDailyTotals.clicks, impressions: gscDailyTotals.impressions })
      .from(gscDailyTotals)
      .where(eq(gscDailyTotals.siteId, siteId))
      .orderBy(asc(gscDailyTotals.date)),
    db
      .select({ date: min(runs.localDate) })
      .from(runs)
      .where(and(eq(runs.siteId, siteId), eq(runs.type, "daily"), eq(runs.status, "succeeded"))),
  ]);
  return { points, huiSince: first?.date ?? null };
}
