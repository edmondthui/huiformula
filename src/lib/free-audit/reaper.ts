import { and, eq, isNull, lt, or } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";
import { releaseFreeAuditClaim } from "./claim";
import { releaseSpend, utcDay } from "./spend";

/** R21 fixed user-facing copy; the raw reason goes to internal_error only. */
export const REAPED_RUN_MESSAGE = "This audit could not start. It did not use up your free audit.";

const MIN_AGE_MS = 10 * 60 * 1000;
const SLOW_LIMIT_MS = 30 * 60 * 1000;
/** Trigger.dev run states in which the run is making progress (or about to). */
const ACTIVE = new Set(["QUEUED", "DEQUEUED", "EXECUTING", "WAITING"]);

export interface TriggerRunInfo {
  status: string;
  createdAt: Date;
}

/**
 * Finds free runs whose Trigger.dev hand-off "succeeded" but never started (wrong project,
 * PENDING_VERSION, expired...) and unsticks them. First time: re-trigger once. Second time: fail
 * the run cleanly (fixed copy, claim + spend released, owner emailed).
 *
 * Note: the re-trigger uses the same global idempotency key. If Trigger dedupes it to the stuck
 * run, nothing changes and the next pass fails the run cleanly. That is acceptable.
 *
 * Every write is guarded by `status = 'queued' AND claimed_by IS NULL`, so a run a worker claims
 * concurrently is never touched. Logs carry HUI run ids only.
 */
export async function reapStuckRuns(args: {
  db: Db;
  now: Date;
  retrieveTriggerRun: (triggerRunId: string) => Promise<TriggerRunInfo | null>;
  enqueue: (runId: string) => Promise<void>;
  notify: (runId: string) => Promise<void>;
}): Promise<{ requeued: string[]; failed: string[] }> {
  const { db, now, retrieveTriggerRun, enqueue, notify } = args;
  const cutoff = new Date(now.getTime() - MIN_AGE_MS);
  const candidates = await db
    .select({ id: runs.id, triggerRunId: runs.triggerRunId, requeueCount: runs.requeueCount, budget: runs.tokenBudget })
    .from(runs)
    .where(
      and(
        eq(runs.status, "queued"),
        eq(runs.spendReserved, true),
        isNull(runs.claimedBy),
        or(isNull(runs.enqueuedAt), lt(runs.enqueuedAt, cutoff)),
      ),
    );

  const requeued: string[] = [];
  const failed: string[] = [];
  for (const run of candidates) {
    let reason: string | null = null; // null = healthy, just slow
    if (!run.triggerRunId) {
      reason = "no trigger run recorded";
    } else {
      let info: TriggerRunInfo | null = null;
      try {
        info = await retrieveTriggerRun(run.triggerRunId);
      } catch {
        info = null;
      }
      if (!info) reason = "trigger run not found or unreadable";
      else if (!ACTIVE.has(info.status)) reason = `trigger run status ${info.status}`;
      else if (now.getTime() - info.createdAt.getTime() >= SLOW_LIMIT_MS) reason = `trigger run still ${info.status} after 30 minutes`;
    }
    if (reason === null) continue;

    const unclaimed = and(eq(runs.id, run.id), eq(runs.status, "queued"), isNull(runs.claimedBy));
    if (run.requeueCount === 0) {
      const bumped = await db
        .update(runs)
        .set({ requeueCount: 1 })
        .where(and(unclaimed, eq(runs.requeueCount, 0)))
        .returning({ id: runs.id });
      if (bumped.length === 0) continue;
      console.warn(`reaper: re-triggering stuck run ${run.id}`);
      try {
        await enqueue(run.id);
        requeued.push(run.id);
      } catch {
        // Hand-off still failing: requeue_count is already 1, so the next pass fails the run cleanly.
      }
      continue;
    }

    const didFail = await db.transaction(async (tx) => {
      const done = await tx
        .update(runs)
        .set({ status: "failed", error: REAPED_RUN_MESSAGE, internalError: `reaper: ${reason}`, finishedAt: now, spendReserved: false })
        .where(and(unclaimed, eq(runs.spendReserved, true)))
        .returning({ id: runs.id });
      if (done.length === 0) return false;
      await releaseFreeAuditClaim(tx as unknown as Db, run.id, now);
      await releaseSpend(tx as unknown as Db, utcDay(now), run.budget);
      return true;
    });
    if (!didFail) continue;
    console.warn(`reaper: failed stuck run ${run.id}`);
    failed.push(run.id);
    await notify(run.id);
  }
  return { requeued, failed };
}
