import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { runs, sites } from "@/lib/db/schema";
import { isSiteEntitled } from "./entitlement";
import { isFullCrawlDay } from "./pipeline";

export const DISPATCH_CHUNK_SIZE = 100;

export interface DueDailyRun {
  runId: string;
  siteId: string;
  localDate: string;
}

/** The site's local calendar date (YYYY-MM-DD) and hour (0-23) at `now`. An invalid timezone falls back to UTC. */
export function localDateAndHour(timezone: string, now: Date): { localDate: string; hour: number } {
  const parts = (tz: string) => {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    });
    return Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  };
  let p: Record<string, string>;
  try {
    p = parts(timezone);
  } catch {
    p = parts("UTC");
  }
  return { localDate: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24 };
}

/** Name of the global idempotency key for one site's daily run on one local date (shared by the dispatcher and Run now). */
export function dailyRunKeyName(siteId: string, localDate: string): string {
  return `daily:${siteId}:${localDate}`;
}

/**
 * Inserts the daily run row for (site, local date): the single place the row shape is built.
 * The partial unique index makes it idempotent; returns the new run id, or null when one already exists.
 */
export async function insertDailyRun(db: Db, siteId: string, localDate: string): Promise<string | null> {
  const inserted = await db
    .insert(runs)
    .values({ siteId, type: "daily", mode: "paid", tokenBudget: 0, localDate, full: isFullCrawlDay(siteId, localDate) })
    .onConflictDoNothing()
    .returning({ id: runs.id });
  return inserted[0]?.id ?? null;
}

/**
 * Creates today's daily run for every entitled, enabled site whose local hour has reached its daily hour.
 * The partial unique index (site, local date) makes this idempotent: only rows actually inserted are returned.
 * A skipped tick is caught up by a later one the same local date because the test is `>=`.
 */
export async function createDueDailyRuns(db: Db, now: Date): Promise<DueDailyRun[]> {
  const candidates = await db.select().from(sites).where(eq(sites.dailyEnabled, true));
  const created: DueDailyRun[] = [];
  for (const site of candidates) {
    const { localDate, hour } = localDateAndHour(site.timezone, now);
    if (hour < site.dailyHour) continue;
    if (!(await isSiteEntitled(db, site.id))) continue;
    const runId = await insertDailyRun(db, site.id, localDate);
    if (runId) created.push({ runId, siteId: site.id, localDate });
  }
  return created;
}

function previousDay(localDate: string): string {
  return new Date(Date.parse(`${localDate}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/**
 * Today's (and the previous local day's, for a Run now pressed after the last tick) daily runs that were created but never handed to Trigger (an earlier tick failed after the insert).
 * The unique index stops re-creation, so the dispatcher must pick these up explicitly.
 */
export async function unenqueuedDailyRuns(db: Db, now: Date): Promise<DueDailyRun[]> {
  const rows = await db
    .select({ runId: runs.id, siteId: runs.siteId, localDate: runs.localDate, timezone: sites.timezone })
    .from(runs)
    .innerJoin(sites, eq(sites.id, runs.siteId))
    .where(and(eq(runs.type, "daily"), eq(runs.status, "queued"), isNull(runs.enqueuedAt)));
  return rows
    .filter((r) => {
      if (r.localDate === null) return false;
      const today = localDateAndHour(r.timezone, now).localDate;
      return r.localDate === today || r.localDate === previousDay(today);
    })
    .map((r) => ({ runId: r.runId, siteId: r.siteId, localDate: r.localDate as string }));
}

export interface DispatchDeps {
  db: Db;
  now: Date;
  /** Hands one chunk to Trigger. Per-item run ids are not available (R17): the daily-run task stamps its own trigger_run_id. */
  trigger: (chunk: DueDailyRun[]) => Promise<void>;
  /** Nightly Agency extra-site quantity repair (syncs with Stripe); run in the EXTRA_SITE_SWEEP_UTC_HOUR tick only. */
  sweepExtraSites?: () => Promise<unknown>;
}

/** The hourly tick in which the nightly extra-site sweep runs (UTC). */
export const EXTRA_SITE_SWEEP_UTC_HOUR = 4;

/** One hourly tick: create due runs, then hand every still-unenqueued run of today to Trigger in chunks. */
export async function dispatchDailyRuns(deps: DispatchDeps): Promise<{ created: number; enqueued: number; failedChunks: number }> {
  const { db, now } = deps;
  const created = await createDueDailyRuns(db, now);
  const pending = await unenqueuedDailyRuns(db, now);
  const byId = new Map<string, DueDailyRun>();
  for (const r of [...created, ...pending]) byId.set(r.runId, r);
  const all = [...byId.values()];
  let enqueued = 0;
  let failedChunks = 0;
  for (let i = 0; i < all.length; i += DISPATCH_CHUNK_SIZE) {
    const chunk = all.slice(i, i + DISPATCH_CHUNK_SIZE);
    try {
      await deps.trigger(chunk);
    } catch (err) {
      // A failed chunk must not stop later ones; its runs stay unenqueued and the next tick picks them up.
      failedChunks += 1;
      console.error("daily dispatch chunk failed:", err instanceof Error ? err.name : "unknown error");
      continue;
    }
    enqueued += chunk.length;
    // The stamp is liveness bookkeeping; a failure to store it must never fail the hand-off.
    for (const item of chunk) {
      try {
        await db
          .update(runs)
          .set({ enqueuedAt: new Date() })
          .where(eq(runs.id, item.runId));
      } catch (err) {
        console.error("daily run stamp failed:", err instanceof Error ? err.name : "unknown error");
      }
    }
  }
  if (deps.sweepExtraSites && now.getUTCHours() === EXTRA_SITE_SWEEP_UTC_HOUR) {
    // After the hand-off, so Stripe latency never delays daily runs; a failure never fails the tick.
    try {
      await deps.sweepExtraSites();
    } catch (err) {
      console.error("agency extra-site sweep failed:", err instanceof Error ? err.name : "unknown error");
    }
  }
  return { created: created.length, enqueued, failedChunks };
}
