import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import { eq } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";
import type { dailyRun } from "@/trigger/daily-run";
import { dailyRunKeyName } from "./dispatch";

/**
 * Hands one daily run to the `daily-run` task with the same global key the hourly dispatcher uses,
 * so Run now and the schedule can never double-run a site's local date. Throws if the hand-off fails
 * (the run stays queued with enqueued_at NULL and the dispatcher's pickup retries it).
 *
 * `fresh`: the run was revived (it was skipped earlier today while its site was paused, and was
 * already triggered under this key). The key is reset first, so Trigger starts a real new run
 * instead of returning the finished one; the reset also frees the key for the dispatcher's pickup
 * if this hand-off fails. Best-effort: the pipeline's atomic claim keeps a double run safe.
 */
export async function enqueueDailyRun(db: Db, run: { runId: string; siteId: string; localDate: string }, opts: { fresh?: boolean } = {}): Promise<void> {
  const idempotencyKey = await idempotencyKeys.create(dailyRunKeyName(run.siteId, run.localDate), { scope: "global" });
  if (opts.fresh) {
    try {
      await idempotencyKeys.reset("daily-run", idempotencyKey);
    } catch (err) {
      console.warn("daily run idempotency key reset failed:", err instanceof Error ? err.name : "unknown error");
    }
  }
  await tasks.trigger<typeof dailyRun>("daily-run", { runId: run.runId }, { idempotencyKey });
  // Liveness bookkeeping only: a failure to store the stamp must not fail the hand-off.
  try {
    await db.update(runs).set({ enqueuedAt: new Date() }).where(eq(runs.id, run.runId));
  } catch (err) {
    console.error("daily run stamp failed:", err instanceof Error ? err.name : "unknown error");
  }
}
