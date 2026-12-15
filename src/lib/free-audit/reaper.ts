import { and, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { ARTICLE_RUN_COPY, INTERVIEW_FAILED_COPY, VOICE_FAILED_COPY } from "@/lib/articles/copy";
import { markFailed } from "@/lib/articles/items";
import { ARTICLE_FAILED_COPY } from "@/lib/articles/types";
import type { Db } from "@/lib/db/client";
import { articles, runs } from "@/lib/db/schema";
import { PROPOSAL_FAILED_MESSAGE } from "@/lib/queue/copy";
import { TOPICS_FAILED_COPY } from "@/lib/topics/copy";
import { releaseFreeAuditClaim } from "./claim";
import { releaseSpend, utcDay } from "./spend";

/** R21 fixed user-facing copy; the raw reason goes to internal_error only. */
export const REAPED_RUN_MESSAGE = "This audit could not start. It did not use up your free audit.";

/** Reaped non-free (beta) runs never touched a free-audit claim, so say only that nothing was charged. */
export const REAPED_NON_FREE_MESSAGE = "This audit could not start. Nothing was charged.";

const MIN_AGE_MS = 10 * 60 * 1000;
const BACKLOG_LIMIT_MS = 2 * 60 * 60 * 1000;
/** Executing runs are bounded by maxDuration / onFailure, so the reaper never touches them. */
const RUNNING = new Set(["EXECUTING", "WAITING"]);
/** Waiting for capacity: legitimately slow under backlog, stuck only after BACKLOG_LIMIT_MS. */
const BACKLOGGED = new Set(["QUEUED", "DEQUEUED", "DELAYED"]);

export interface TriggerRunInfo {
  status: string;
  createdAt: Date;
}

/**
 * Finds free runs whose Trigger.dev hand-off "succeeded" but never started (wrong project,
 * PENDING_VERSION, expired...) and unsticks them. First time: re-trigger once. Second time: fail
 * the run cleanly (fixed copy, claim + spend released, owner emailed).
 *
 * Re-triggering goes through the caller's `enqueue`, which resets the global idempotency key first
 * (enqueueAuditRun fresh mode) so the retry is a real new Trigger run; the atomic pipeline claim
 * keeps an accidental double run safe.
 *
 * Every write is guarded by `status = 'queued' AND claimed_by IS NULL`, so a run a worker claims
 * concurrently is never touched. Logs carry HUI run ids only.
 */
export async function reapStuckRuns(args: {
  db: Db;
  now: Date;
  /** Resolves null ONLY when Trigger says the run does not exist (404); throws on any other error. */
  retrieveTriggerRun: (triggerRunId: string) => Promise<TriggerRunInfo | null>;
  enqueue: (runId: string) => Promise<void>;
  notify: (runId: string) => Promise<void>;
}): Promise<{ requeued: string[]; failed: string[] }> {
  const { db, now, retrieveTriggerRun, enqueue, notify } = args;
  const cutoff = new Date(now.getTime() - MIN_AGE_MS);
  const candidates = await db
    .select({ id: runs.id, triggerRunId: runs.triggerRunId, requeueCount: runs.requeueCount, budget: runs.tokenBudget, spendDay: runs.spendDay, enqueuedAt: runs.enqueuedAt, mode: runs.mode, spendReserved: runs.spendReserved })
    .from(runs)
    .where(
      and(
        eq(runs.status, "queued"),
        // Free/beta runs hold a platform reservation; paid audits (owner's key) never do.
        or(eq(runs.spendReserved, true), and(eq(runs.mode, "paid"), eq(runs.type, "audit"), eq(runs.spendReserved, false))),
        isNull(runs.claimedBy),
        or(
          lt(runs.enqueuedAt, cutoff),
          // Pre-change rows only; a NULL enqueued_at without a trigger run is a hand-off in flight.
          and(isNull(runs.enqueuedAt), isNotNull(runs.triggerRunId)),
        ),
      ),
    );

  const requeued: string[] = [];
  const failed: string[] = [];
  for (const run of candidates) {
    let reason: string | null;
    try {
      reason = await stuckReason(run, retrieveTriggerRun, now);
    } catch {
      // Transient Trigger error: not evidence of a stuck run. Leave it for the next pass.
      console.warn(`reaper: could not read Trigger state for run ${run.id}; skipping`);
      continue;
    }
    if (reason === null) continue;

    const unclaimed = and(eq(runs.id, run.id), eq(runs.status, "queued"), isNull(runs.claimedBy), eq(runs.spendReserved, run.spendReserved));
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
        .set({ status: "failed", error: run.mode === "free" ? REAPED_RUN_MESSAGE : REAPED_NON_FREE_MESSAGE, internalError: `reaper: ${reason}`, finishedAt: now, spendReserved: false })
        .where(unclaimed)
        .returning({ id: runs.id });
      if (done.length === 0) return false;
      // A paid audit (owner's key) never held a free-audit claim or platform spend.
      if (!run.spendReserved) return true;
      await releaseFreeAuditClaim(tx as unknown as Db, run.id, now);
      // Only give tokens back to the day row they were taken from; otherwise (other day, legacy
      // NULL) leave the totals alone: failing closed on money beats guessing.
      if (run.spendDay === utcDay(now)) await releaseSpend(tx as unknown as Db, run.spendDay, run.budget);
      return true;
    });
    if (!didFail) continue;
    console.warn(`reaper: failed stuck run ${run.id}`);
    failed.push(run.id);
    await notify(run.id);
  }
  failed.push(...(await reapStuckTaskRuns(db, now, retrieveTriggerRun)));
  await reapStuckQueuedArticles(db, now);
  return { requeued, failed };
}

/** A `queued` article untouched this long with no writing run under way is stuck. */
const QUEUED_ARTICLE_LIMIT_MS = 2 * 60 * 60 * 1000;

/**
 * Articles left `queued` with no `runs` row under way (the write-article run never started, or
 * crashed before it recorded its run, so its onFailure found nothing to fail) would stay queued
 * for ever, and autopilot waits while any article is queued. One untouched for 2 hours with no
 * queued or running `article` run linked to it is failed with the generic article copy
 * (`markFailed`: a Rewrite goes back to `ready`). Each is re-checked with its row locked, the same
 * lock a starting write takes, so an article a run has just picked up is left alone. Returns the
 * article ids; logs ids only.
 */
export async function reapStuckQueuedArticles(db: Db, now: Date): Promise<string[]> {
  const cutoff = new Date(now.getTime() - QUEUED_ARTICLE_LIMIT_MS);
  const noActiveRun = sql`NOT EXISTS (SELECT 1 FROM ${runs} WHERE ${runs.articleId} = ${articles.id} AND ${runs.type} = 'article' AND ${runs.status} IN ('queued', 'running'))`;
  const stale = and(eq(articles.status, "queued"), lt(articles.updatedAt, cutoff), noActiveRun);
  const candidates = await db.select({ id: articles.id }).from(articles).where(stale).limit(500);
  const failed: string[] = [];
  for (const { id } of candidates) {
    const done = await db.transaction(async (tx) => {
      const [locked] = await tx
        .select({ id: articles.id })
        .from(articles)
        .where(and(eq(articles.id, id), stale))
        .for("update");
      if (!locked) return false;
      return markFailed(tx as unknown as Db, id, now, { error: ARTICLE_FAILED_COPY });
    });
    if (!done) continue;
    console.warn(`reaper: failed stuck queued article ${id}`);
    failed.push(id);
  }
  return failed;
}

/** null = healthy (executing, or waiting for capacity for less than 2 hours); else why it is stuck. Throws on a transient Trigger error. */
async function stuckReason(
  run: { triggerRunId: string | null; enqueuedAt: Date | null },
  retrieveTriggerRun: (triggerRunId: string) => Promise<TriggerRunInfo | null>,
  now: Date,
): Promise<string | null> {
  if (!run.triggerRunId) return "no trigger run recorded";
  const info = await retrieveTriggerRun(run.triggerRunId);
  if (!info) return "trigger run not found";
  if (RUNNING.has(info.status)) return null;
  if (BACKLOGGED.has(info.status)) {
    const since = run.enqueuedAt ?? info.createdAt;
    return now.getTime() - since.getTime() >= BACKLOG_LIMIT_MS ? `trigger run still ${info.status} after 2 hours` : null;
  }
  return `trigger run status ${info.status}`;
}

/** Fixed owner-facing copy for a reaped task-created run, per type. */
const TASK_RUN_FAILED_COPY = {
  proposal: PROPOSAL_FAILED_MESSAGE,
  topics: TOPICS_FAILED_COPY.failed,
  voice: VOICE_FAILED_COPY.failed,
  article: ARTICLE_RUN_COPY.failed,
  interview: INTERVIEW_FAILED_COPY,
} as const;
type TaskRunType = keyof typeof TASK_RUN_FAILED_COPY;
const TASK_RUN_TYPES = Object.keys(TASK_RUN_FAILED_COPY) as TaskRunType[];

/**
 * Proposal, voice and article runs (owner's key) are created by their own task
 * (propose-changes, build-voice, write-article), so a row exists only once its Trigger run has
 * started. Topics runs are reserved `queued` at enqueue time (`reserveTopicsRun`, age from
 * enqueued_at): one whose hand-off never recorded a Trigger run id, or whose Trigger run was
 * cancelled, is gone or never got capacity, is failed here like the others. One left
 * queued/running whose Trigger run has ended (crash without onFailure), is gone, or never got
 * capacity blocks "Propose fixes now", the automatic topics trigger, "Suggest more" (one active
 * topics run per site) or the article for the site: fail it with its type's fixed
 * copy. Not re-triggered: the row does not record its payload. No claim or spend to release. The
 * update is guarded on the row still being queued/running. MIN_AGE_MS (10 min) is already past
 * suggest-topics's maxDuration (300s); an EXECUTING run is left alone whatever its age.
 * A reaped article run also fails its article (fixed copy, cap slot freed) unless the article has
 * moved on to another run.
 *
 * Interview runs are one streamed chat reply each, started by the chat route with no Trigger run
 * (no trigger_run_id, so they always count as stuck once old). One still `running` after 10
 * minutes is a stream that died without reporting back (a reply is capped at 600 tokens and the
 * route at 60 seconds): it is failed and charged its estimate (its token_budget), the same rule as
 * a failed stream without usage, so it stops reserving budget and blocking the next turn.
 */
async function reapStuckTaskRuns(
  db: Db,
  now: Date,
  retrieveTriggerRun: (triggerRunId: string) => Promise<TriggerRunInfo | null>,
): Promise<string[]> {
  const cutoff = new Date(now.getTime() - MIN_AGE_MS);
  const candidates = await db
    .select({ id: runs.id, type: runs.type, triggerRunId: runs.triggerRunId, enqueuedAt: runs.enqueuedAt, articleId: runs.articleId })
    .from(runs)
    .where(
      and(
        inArray(runs.type, TASK_RUN_TYPES),
        eq(runs.mode, "paid"),
        inArray(runs.status, ["queued", "running"]),
        or(lt(runs.enqueuedAt, cutoff), and(isNull(runs.enqueuedAt), lt(runs.startedAt, cutoff))),
      ),
    );
  const failed: string[] = [];
  for (const run of candidates) {
    let reason: string | null;
    try {
      reason = await stuckReason(run, retrieveTriggerRun, now);
    } catch {
      console.warn(`reaper: could not read Trigger state for run ${run.id}; skipping`);
      continue;
    }
    if (reason === null) continue;
    const done = await db
      .update(runs)
      .set({
        status: "failed",
        error: TASK_RUN_FAILED_COPY[run.type as TaskRunType],
        internalError: `reaper: ${reason}`,
        finishedAt: now,
        ...(run.type === "interview" ? { tokensUsed: sql`greatest(${runs.tokensUsed}, ${runs.tokenBudget})` } : {}),
      })
      .where(and(eq(runs.id, run.id), inArray(runs.status, ["queued", "running"])))
      .returning({ id: runs.id });
    if (done.length === 0) continue;
    if (run.type === "article" && run.articleId) await markFailed(db, run.articleId, now, { runId: run.id });
    console.warn(`reaper: failed stuck run ${run.id}`);
    failed.push(run.id);
  }
  return failed;
}
