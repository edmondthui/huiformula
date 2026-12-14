import { and, desc, eq } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { displayRunStatus, isSkippedRun, DAILY_RUN_PAUSED_MESSAGE, type DisplayRunStatus } from "@/lib/daily/run-display";
import { runs, sites, type RunStatus } from "@/lib/db/schema";
import { insertDailyRun, localDateAndHour } from "@/lib/daily/dispatch";

export interface LoopView {
  enabled: boolean;
  timezone: string;
  dailyHour: number;
  nextRunAt: string | null;
  todayRun: { status: DisplayRunStatus; runId: string } | null;
  history: {
    runId: string;
    localDate: string;
    status: DisplayRunStatus;
    full: boolean | null;
    durationMs: number | null;
    emails: number | null;
    finishedAt: string | null;
  }[];
}

const HISTORY_LIMIT = 30;
const HOUR_MS = 3_600_000;
/** The dispatcher ticks hourly at :07 UTC. */
const TICK_MINUTE = 7;

/**
 * The next dispatcher tick (hourly at :07 UTC) that will create this site's daily run: the first tick after
 * `now` whose local hour has reached `dailyHour`, on a local date that has no run yet. When today's run exists
 * that means tomorrow's; when today's hour has passed without a run it is simply the next tick (catch-up).
 */
export function nextDailyRunAt(timezone: string, dailyHour: number, now: Date, todayRunExists: boolean): Date {
  const today = localDateAndHour(timezone, now).localDate;
  const base = new Date(now);
  base.setUTCSeconds(0, 0);
  base.setUTCMinutes(TICK_MINUTE);
  let tick = base.getTime() > now.getTime() ? base : new Date(base.getTime() + HOUR_MS);
  // Local dates are at most ~26h apart across zones, so 72 hourly ticks always contain a qualifying one.
  for (let i = 0; i < 72; i++) {
    const { localDate, hour } = localDateAndHour(timezone, tick);
    if (hour >= dailyHour && (!todayRunExists || localDate > today)) return tick;
    tick = new Date(tick.getTime() + HOUR_MS);
  }
  return tick;
}

export async function buildLoopView(db: Db, siteId: string, now: Date): Promise<LoopView> {
  const [site] = await db.select().from(sites).where(eq(sites.id, siteId));
  if (!site) throw new Error("site not found");
  const rows = await db
    .select()
    .from(runs)
    .where(and(eq(runs.siteId, siteId), eq(runs.type, "daily")))
    .orderBy(desc(runs.localDate))
    .limit(HISTORY_LIMIT);
  const today = localDateAndHour(site.timezone, now).localDate;
  const todayRow = rows.find((r) => r.localDate === today);
  return {
    enabled: site.dailyEnabled,
    timezone: site.timezone,
    dailyHour: site.dailyHour,
    nextRunAt: site.dailyEnabled ? nextDailyRunAt(site.timezone, site.dailyHour, now, Boolean(todayRow)).toISOString() : null,
    todayRun: todayRow ? { status: displayRunStatus(todayRow), runId: todayRow.id } : null,
    history: rows.map((r) => ({
      runId: r.id,
      localDate: r.localDate ?? "",
      status: displayRunStatus(r),
      full: r.status === "succeeded" && !isSkippedRun(r) ? r.full : null,
      durationMs: r.usage?.durationMs ?? null,
      emails: r.usage?.emails ?? null,
      finishedAt: r.finishedAt ? r.finishedAt.toISOString() : null,
    })),
  };
}

/**
 * Creates today's daily run for the site now (same row and unique index as the scheduler), or reports the
 * one that already exists. A paused site (over the plan's site limit) gets no run. Today's run that
 * was skipped because the site was paused then (it never ran) is reused: it goes back to queued and
 * counts as created, marked `revived` (its Trigger idempotency key must be reset before the hand-off).
 * The caller hands a created run to Trigger.
 */
export async function createRunNow(
  db: Db,
  siteId: string,
  now: Date,
): Promise<{ kind: "created"; runId: string; localDate: string; revived?: true } | { kind: "exists"; status: RunStatus } | { kind: "paused" }> {
  const [site] = await db.select({ timezone: sites.timezone, pausedAt: sites.pausedAt }).from(sites).where(eq(sites.id, siteId));
  if (!site) throw new Error("site not found");
  if (site.pausedAt) return { kind: "paused" };
  const { localDate } = localDateAndHour(site.timezone, now);
  const runId = await insertDailyRun(db, siteId, localDate);
  if (runId) return { kind: "created", runId, localDate };
  const today = and(eq(runs.siteId, siteId), eq(runs.type, "daily"), eq(runs.localDate, localDate));
  const [revived] = await db
    .update(runs)
    .set({ status: "queued", error: null, internalError: null, claimedBy: null, startedAt: null, finishedAt: null, enqueuedAt: null })
    .where(and(today, eq(runs.status, "succeeded"), eq(runs.error, DAILY_RUN_PAUSED_MESSAGE)))
    .returning({ id: runs.id });
  // Already triggered once under today's key: the caller must hand it off with a fresh key.
  if (revived) return { kind: "created", runId: revived.id, localDate, revived: true };
  const [existing] = await db.select({ status: runs.status }).from(runs).where(today);
  return { kind: "exists", status: existing?.status ?? "queued" };
}
