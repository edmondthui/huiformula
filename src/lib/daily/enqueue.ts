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
 */
export async function enqueueDailyRun(db: Db, run: { runId: string; siteId: string; localDate: string }): Promise<void> {
  const idempotencyKey = await idempotencyKeys.create(dailyRunKeyName(run.siteId, run.localDate), { scope: "global" });
  await tasks.trigger<typeof dailyRun>("daily-run", { runId: run.runId }, { idempotencyKey });
  // Liveness bookkeeping only: a failure to store the stamp must not fail the hand-off.
  try {
    await db.update(runs).set({ enqueuedAt: new Date() }).where(eq(runs.id, run.runId));
  } catch (err) {
    console.error("daily run stamp failed:", err instanceof Error ? err.name : "unknown error");
  }
}
