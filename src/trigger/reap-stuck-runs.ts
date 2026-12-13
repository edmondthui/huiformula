import { runs, schedules } from "@trigger.dev/sdk";
import { db } from "@/lib/db/client";
import { enqueueAuditRun } from "@/lib/free-audit/enqueue";
import { notifyFreeAuditFinished } from "@/lib/free-audit/notify";
import { reapStuckRuns } from "@/lib/free-audit/reaper";

/** Every 10 minutes: re-trigger (once), then cleanly fail, free runs that were handed off but never started. */
export const reapStuckRunsTask = schedules.task({
  id: "reap-stuck-runs",
  cron: "*/10 * * * *",
  run: async () => {
    const result = await reapStuckRuns({
      db,
      now: new Date(),
      retrieveTriggerRun: async (id) => {
        const run = await runs.retrieve(id);
        return { status: run.status, createdAt: run.createdAt };
      },
      enqueue: enqueueAuditRun,
      notify: (runId) => notifyFreeAuditFinished(db, runId),
    });
    return { requeued: result.requeued.length, failed: result.failed.length };
  },
});
