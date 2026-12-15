import { and, asc, count, desc, eq, inArray } from "drizzle-orm";
import { displayRunStatus, type DisplayRunStatus } from "@/lib/daily/run-display";
import { isMissedRun } from "@/lib/daily/view";
import type { DailyReadout } from "@/lib/daily/readout-types";
import type { Db } from "@/lib/db/client";
import { articles, auditReports, dailyReadouts, gscConnections, runs, sites } from "@/lib/db/schema";
import { pendingCounts } from "./queue";

export interface SiteCard {
  siteId: string;
  domain: string;
  score: { value: number | null; partial: boolean; source: "daily" | "audit"; at: string } | null; // null = never scored
  scoreReason: string | null;
  daily: {
    enabled: boolean;
    /** "skipped": the run was refused because the site was paused. */
    lastRunStatus: DisplayRunStatus | null;
    lastRunAt: string | null;
    missed: boolean;
  };
  gscConnected: boolean;
  /** Over the plan's site limit: no daily runs until the plan allows it again. */
  paused: boolean;
  /** Change items waiting for the owner (owners with paid access only; 0 otherwise). */
  toReview: number;
  /** Articles ready for the owner to review. */
  articlesWaiting: number;
}

const REACHABILITY_REASON = {
  unreachable: "HUI couldn't reach the site",
  blocked: "The site blocked HUI's crawler",
} as const;

/** Why the latest daily score is null: the readout's own reason when it has one, else fixed copy. */
function nullScoreReason(readout: DailyReadout): string | null {
  if (readout.reachability === "ok") return readout.notMeasured[0]?.reason ?? null;
  const own = readout.notMeasured.find((n) => n.reason)?.reason;
  return own ?? REACHABILITY_REASON[readout.reachability];
}

/** One card per site (daily status reflects entitlement: `paid` is whether the owner has paid access) the account owns (duplicates by domain are listed separately), ordered by domain then created. */
export async function listSiteCards(db: Db, accountId: string, now: Date, paid: boolean): Promise<SiteCard[]> {
  const owned = await db
    .select()
    .from(sites)
    .where(eq(sites.accountId, accountId))
    .orderBy(asc(sites.domain), asc(sites.createdAt));
  if (owned.length === 0) return [];
  const ids = owned.map((s) => s.id);

  const [lastRuns, dailyRows, auditRows, conns, pending, readyRows] = await Promise.all([
    db
      .selectDistinctOn([runs.siteId], { siteId: runs.siteId, status: runs.status, error: runs.error, localDate: runs.localDate, finishedAt: runs.finishedAt, startedAt: runs.startedAt })
      .from(runs)
      .where(and(inArray(runs.siteId, ids), eq(runs.type, "daily")))
      .orderBy(runs.siteId, desc(runs.localDate)),
    db
      .selectDistinctOn([runs.siteId], { siteId: runs.siteId, localDate: runs.localDate, data: dailyReadouts.data })
      .from(runs)
      .innerJoin(dailyReadouts, eq(dailyReadouts.runId, runs.id))
      .where(and(inArray(runs.siteId, ids), eq(runs.type, "daily"), eq(runs.status, "succeeded")))
      .orderBy(runs.siteId, desc(runs.localDate)),
    db
      .selectDistinctOn([runs.siteId], { siteId: runs.siteId, runId: runs.id, score: auditReports.score, partial: auditReports.partial, notMeasured: auditReports.notMeasured, finishedAt: runs.finishedAt, createdAt: auditReports.createdAt })
      .from(runs)
      .innerJoin(auditReports, eq(auditReports.runId, runs.id))
      .where(and(inArray(runs.siteId, ids), eq(runs.type, "audit"), eq(runs.status, "succeeded")))
      .orderBy(runs.siteId, desc(runs.finishedAt)),
    db
      .select({ siteId: gscConnections.siteId, status: gscConnections.status, property: gscConnections.property })
      .from(gscConnections)
      .where(inArray(gscConnections.siteId, ids)),
    paid ? pendingCounts(db, ids) : Promise.resolve(new Map<string, number>()),
    db
      .select({ siteId: articles.siteId, n: count() })
      .from(articles)
      .where(and(inArray(articles.siteId, ids), eq(articles.status, "ready")))
      .groupBy(articles.siteId),
  ]);
  const readyBySite = new Map(readyRows.map((r) => [r.siteId, r.n]));

  const lastRunBySite = new Map(lastRuns.map((r) => [r.siteId, r]));
  const dailyBySite = new Map(dailyRows.map((r) => [r.siteId, r]));
  const auditBySite = new Map(auditRows.map((r) => [r.siteId, r]));
  const gscBySite = new Map(conns.map((c) => [c.siteId, c]));

  return owned.map((site): SiteCard => {
    const daily = dailyBySite.get(site.id);
    const audit = auditBySite.get(site.id);
    const last = lastRunBySite.get(site.id);
    const gsc = gscBySite.get(site.id);

    let score: SiteCard["score"] = null;
    let scoreReason: string | null = null;
    if (daily) {
      const readout = daily.data as DailyReadout;
      score = { value: readout.score.score, partial: readout.score.partial, source: "daily", at: daily.localDate ?? readout.localDate };
      if (readout.score.score === null) scoreReason = nullScoreReason(readout);
    } else if (audit) {
      score = { value: audit.score, partial: audit.partial, source: "audit", at: (audit.finishedAt ?? audit.createdAt).toISOString() };
      if (audit.score === null) scoreReason = (audit.notMeasured as { reason?: string }[] | null)?.find((n) => n.reason)?.reason ?? null;
    }

    const paused = site.pausedAt !== null;
    const effectiveEnabled = site.dailyEnabled && paid && !paused;
    const lastAt = last ? (last.finishedAt ?? last.startedAt) : null;
    return {
      siteId: site.id,
      domain: site.domain,
      score,
      scoreReason,
      daily: {
        enabled: effectiveEnabled,
        lastRunStatus: last ? displayRunStatus(last) : null,
        lastRunAt: lastAt ? lastAt.toISOString() : (last?.localDate ?? null),
        missed: isMissedRun({ ...site, dailyEnabled: effectiveEnabled }, now),
      },
      gscConnected: gsc?.status === "active" && !!gsc.property,
      paused,
      toReview: pending.get(site.id) ?? 0,
      articlesWaiting: readyBySite.get(site.id) ?? 0,
    };
  });
}

export interface LatestAudit {
  runId: string;
  score: number | null;
  partial: boolean;
  at: string;
}

/** The site's newest finished audit, for the Overview tab's report link; null when none. */
export async function latestAuditFor(db: Db, siteId: string): Promise<LatestAudit | null> {
  const [row] = await db
    .select({ runId: runs.id, score: auditReports.score, partial: auditReports.partial, finishedAt: runs.finishedAt, createdAt: auditReports.createdAt })
    .from(runs)
    .innerJoin(auditReports, eq(auditReports.runId, runs.id))
    .where(and(eq(runs.siteId, siteId), eq(runs.type, "audit"), eq(runs.status, "succeeded")))
    .orderBy(desc(runs.finishedAt))
    .limit(1);
  if (!row) return null;
  return { runId: row.runId, score: row.score, partial: row.partial, at: (row.finishedAt ?? row.createdAt).toISOString() };
}
