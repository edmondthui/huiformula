import { AbortTaskRunError, task } from "@trigger.dev/sdk";
import { and, eq, ne } from "drizzle-orm";
import { fetchCwv } from "@/lib/audit/cwv";
import { isRetryableError, markRunAbandoned } from "@/lib/audit/pipeline";
import { crawlSite } from "@/lib/crawl/crawler";
import { DAILY_RUN_FAILED_MESSAGE, executeDailyRun, type DailyDeps } from "@/lib/daily/pipeline";
import { notifyDailyOutcome } from "@/lib/daily/notify";
import { db } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";
import { fetchGscData, refreshAccessToken } from "@/lib/gsc/client";
import { articleAfterRun } from "@/lib/articles/autopilot";
import { proposeAfterRun } from "@/lib/queue/enqueue";
import { topicsAfterRun } from "@/lib/topics/enqueue";

const MAX_ATTEMPTS = 3;

/** Owner notification must never fail or retry the run; log the error name only. */
async function notifyBestEffort(runId: string): Promise<void> {
  try {
    await notifyDailyOutcome(db, runId);
  } catch (err) {
    console.warn("daily notification failed", err instanceof Error ? err.name : "unknown");
  }
}

export const dailyRun = task({
  id: "daily-run",
  machine: "small-1x",
  maxDuration: 600,
  queue: { name: "daily-run", concurrencyLimit: 10 },
  retry: { maxAttempts: MAX_ATTEMPTS, factor: 2, minTimeoutInMs: 1_000, maxTimeoutInMs: 30_000, randomize: true },
  // Covers timeouts / crashes / exhausted retries: never leave the run queued or running. Then emails the owner (best-effort).
  onFailure: async ({ payload }: { payload: { runId: string } }) => {
    await markRunAbandoned(db, payload.runId, () => new Date(), DAILY_RUN_FAILED_MESSAGE);
    await notifyBestEffort(payload.runId);
  },
  run: async (payload: { runId: string }, { ctx }) => {
    const [run] = await db.select({ id: runs.id }).from(runs).where(eq(runs.id, payload.runId));
    if (!run) throw new AbortTaskRunError(`run ${payload.runId} not found`);
    // The batch hand-off returns no per-item ids (R17), so the run records its own Trigger id. Never touches a succeeded run.
    await db.update(runs).set({ triggerRunId: ctx.run.id }).where(and(eq(runs.id, payload.runId), ne(runs.status, "succeeded")));
    const deps: DailyDeps = {
      db,
      crawl: crawlSite,
      fetchCwv,
      gsc: { refresh: refreshAccessToken, fetch: fetchGscData },
      pagespeedKey: process.env.PAGESPEED_API_KEY || null,
      now: () => new Date(),
      claimId: ctx.run.id,
      isFinalAttempt: ctx.attempt.number >= MAX_ATTEMPTS,
    };
    try {
      // A run refused because its site is paused ended cleanly: no email, no retry, no proposals.
      if ((await executeDailyRun(payload.runId, deps)) === "done") {
        await notifyBestEffort(payload.runId);
        // Change proposals for paid owners; never throws, never fails this run.
        await proposeAfterRun(db, payload.runId);
        // Topic suggestions until the first success; never throws, never fails this run.
        await topicsAfterRun(db, payload.runId);
        // One autopilot article a day when interviews are off; never throws, never fails this run.
        await articleAfterRun(db, payload.runId);
      }
    } catch (err) {
      // executeDailyRun recorded the sanitized error (status failed unless a retry is coming).
      if (isRetryableError(err)) throw err; // Trigger retries; the run stays running meanwhile.
      throw new AbortTaskRunError(err instanceof Error ? err.message : "daily run failed");
    }
  },
});
