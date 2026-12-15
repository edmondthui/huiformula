import { and, desc, eq } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { dailyReadouts, gscConnections, runs, sites } from "@/lib/db/schema";
import { isGscBetaUser } from "@/lib/gsc/oauth";
import { displayRunStatus, isSkippedRun, type DisplayRunStatus } from "./run-display";
import type { DailyReadout } from "./readout-types";

const MISSED_AFTER_MS = 48 * 3_600_000;
/**
 * R19: a site with daily checks off has nothing to miss. Otherwise missed = no success ever,
 * or the last success is more than 48 h old.
 */
export function isMissedRun(site: { dailyEnabled: boolean; lastDailySuccessAt: Date | null }, now: Date): boolean {
  const last = site.lastDailySuccessAt;
  return site.dailyEnabled && (last === null || now.getTime() - last.getTime() > MISSED_AFTER_MS);
}

const TREND_DAYS = 30;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type GscUiState = "coming_soon" | "connect" | "pick_property" | "connected" | "revoked";

export interface SiteView {
  siteId: string;
  url: string;
  domain: string;
  dailyEnabled: boolean;
  latestReadout: DailyReadout | null;
  /** Oldest first. A null score is a gap in the trend, never 0. */
  scoreTrend: { localDate: string; score: number | null; partial: boolean }[];
  missedRun: { lastSuccessAt: string | null; lastFailure: string | null } | null;
  gsc: { state: GscUiState; property: string | null; googleEmail: string | null };
  /** The site's newest daily run (any status), so the Overview can show one in progress or one that just failed. */
  latestRun: { runId: string; localDate: string; status: DisplayRunStatus; error: string | null } | null;
}

/** The readout of one succeeded daily run of this site, or null (wrong site, not finished, skipped, malformed id). */
export async function readoutForRun(db: Db, siteId: string, runId: string): Promise<DailyReadout | null> {
  if (!UUID.test(runId)) return null;
  const [row] = await db
    .select({ data: dailyReadouts.data })
    .from(runs)
    .innerJoin(dailyReadouts, eq(dailyReadouts.runId, runs.id))
    .where(and(eq(runs.id, runId), eq(runs.siteId, siteId), eq(runs.type, "daily"), eq(runs.status, "succeeded")));
  return row ? (row.data as DailyReadout) : null;
}

/**
 * Everything the site page shows, or null when the site does not exist or is not owned by
 * `accountId` (the page answers 404). `email` is the signed-in user's email (Search Console beta gate); `paid` is whether the owner has paid access (subscription or beta)
 * (daily checks only run for them, so an owner without paid access's site, or a paused site, is never "enabled" or "missed").
 */
export async function buildSiteView(db: Db, siteId: string, accountId: string, now: Date, email: string, paid: boolean): Promise<SiteView | null> {
  if (!UUID.test(siteId)) return null;
  const [site] = await db.select().from(sites).where(and(eq(sites.id, siteId), eq(sites.accountId, accountId)));
  if (!site) return null;

  const rows = await db
    .select({ localDate: runs.localDate, data: dailyReadouts.data })
    .from(runs)
    .innerJoin(dailyReadouts, eq(dailyReadouts.runId, runs.id))
    .where(and(eq(runs.siteId, siteId), eq(runs.type, "daily"), eq(runs.status, "succeeded")))
    .orderBy(desc(runs.localDate))
    .limit(TREND_DAYS);
  const readouts = rows.map((r) => ({ localDate: r.localDate ?? (r.data as DailyReadout).localDate, data: r.data as DailyReadout }));

  const last = site.lastDailySuccessAt;
  // Daily runs happen only for a site that is switched on, owned by someone with paid access, and not paused (over the plan's site limit).
  // The view reports that effective state: `dailyEnabled` below is false otherwise, and such a site is never flagged as having a missed run.
  const effectiveEnabled = site.dailyEnabled && paid && site.pausedAt == null;
  const stale = isMissedRun({ ...site, dailyEnabled: effectiveEnabled }, now);
  let missedRun: SiteView["missedRun"] = null;
  if (stale) {
    const [failed] = await db
      .select({ error: runs.error, finishedAt: runs.finishedAt })
      .from(runs)
      .where(and(eq(runs.siteId, siteId), eq(runs.type, "daily"), eq(runs.status, "failed")))
      .orderBy(desc(runs.finishedAt))
      .limit(1);
    const relevant = failed && (last === null || (failed.finishedAt !== null && failed.finishedAt > last));
    missedRun = { lastSuccessAt: last?.toISOString() ?? null, lastFailure: relevant ? failed.error : null };
  }

  const [newest] = await db
    .select({ id: runs.id, localDate: runs.localDate, status: runs.status, error: runs.error })
    .from(runs)
    .where(and(eq(runs.siteId, siteId), eq(runs.type, "daily")))
    .orderBy(desc(runs.localDate))
    .limit(1);
  const latestRun: SiteView["latestRun"] =
    newest && !isSkippedRun(newest)
      ? { runId: newest.id, localDate: newest.localDate ?? "", status: displayRunStatus(newest), error: newest.status === "failed" ? newest.error : null }
      : null;

  const [conn] = await db.select().from(gscConnections).where(eq(gscConnections.siteId, siteId));
  let state: GscUiState;
  if (conn) state = conn.status !== "active" ? "revoked" : conn.property ? "connected" : "pick_property";
  else state = isGscBetaUser(email) ? "connect" : "coming_soon";

  return {
    siteId,
    url: site.url,
    domain: site.domain,
    dailyEnabled: effectiveEnabled,
    latestReadout: readouts[0]?.data ?? null,
    scoreTrend: readouts
      .map((r) => ({ localDate: r.localDate, score: r.data.score.score, partial: r.data.score.partial }))
      .reverse(),
    missedRun,
    gsc: { state, property: conn?.property ?? null, googleEmail: conn?.googleEmail ?? null },
    latestRun,
  };
}
