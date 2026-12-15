import { NotFoundError, runs, schedules } from "@trigger.dev/sdk";
import { reapStuckPublishing } from "@/lib/articles/publish";
import { db } from "@/lib/db/client";
import { enqueueAuditRun } from "@/lib/free-audit/enqueue";
import { notifyFreeAuditFinished } from "@/lib/free-audit/notify";
import { reapStuckRuns } from "@/lib/free-audit/reaper";

/**
 * Every 10 minutes at :05, :15, ... (offset so it never races the hourly :00 release): re-trigger (once), then cleanly fail, free runs that were handed off but never started.
 * Also gives back articles stuck `publishing` for 30 minutes (publishing has no `runs` row of its own),
 * and fails articles stuck `queued` for 2 hours with no writing run under way (inside reapStuckRuns).
 */
export const reapStuckRunsTask = schedules.task({
  id: "reap-stuck-runs",
  cron: "5-59/10 * * * *",
  run: async () => {
    const result = await reapStuckRuns({
      db,
      now: new Date(),
      retrieveTriggerRun: async (id) => {
        try {
          const run = await runs.retrieve(id);
          return { status: run.status, createdAt: run.createdAt };
        } catch (err) {
          if (err instanceof NotFoundError) return null; // only a 404 means "stuck"
          throw err;
        }
      },
      enqueue: (runId) => enqueueAuditRun(runId, db, { fresh: true }),
      notify: (runId) => notifyFreeAuditFinished(db, runId),
    });
    const publishing = await reapStuckPublishing(db, new Date());
    return { requeued: result.requeued.length, failed: result.failed.length, publishing: publishing.length };
  },
});
