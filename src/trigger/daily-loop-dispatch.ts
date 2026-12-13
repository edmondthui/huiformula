import { batch, idempotencyKeys, schedules, tasks } from "@trigger.dev/sdk";
import { dispatchDailyRuns, type DueDailyRun } from "@/lib/daily/dispatch";
import { db } from "@/lib/db/client";
import type { dailyRun } from "@/trigger/daily-run";

/** Hands one chunk to `daily-run`. The global-scoped key makes a re-dispatch of the same site and date a no-op. */
async function triggerChunk(chunk: DueDailyRun[]): Promise<(string | null)[]> {
  const items = await Promise.all(
    chunk.map(async (r) => ({
      payload: { runId: r.runId },
      options: { idempotencyKey: await idempotencyKeys.create(`daily:${r.siteId}:${r.localDate}`, { scope: "global" }) },
    })),
  );
  const handle = await tasks.batchTrigger<typeof dailyRun>("daily-run", items);
  // The batch handle carries no per-item run ids; read them back (same order as the items). Best-effort.
  try {
    const details = await batch.retrieve(handle.batchId);
    if (details.runs.length === chunk.length) return details.runs;
  } catch (err) {
    console.warn("daily batch retrieve failed:", err instanceof Error ? err.name : "unknown error");
  }
  return chunk.map(() => null);
}

/** Hourly at :07: create today's daily run for each due site (one per local date) and hand them to `daily-run`. */
export const dailyLoopDispatch = schedules.task({
  id: "daily-loop-dispatch",
  cron: "7 * * * *",
  run: async () => dispatchDailyRuns({ db, now: new Date(), trigger: triggerChunk }),
});
