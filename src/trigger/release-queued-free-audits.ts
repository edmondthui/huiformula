import { schedules } from "@trigger.dev/sdk";
import { db } from "@/lib/db/client";
import { enqueueAuditRun, getDailyTokenCap } from "@/lib/free-audit/enqueue";
import { releaseQueuedFreeAudits } from "@/lib/free-audit/release";

/** Hourly: start queued free audits (FIFO) while today's platform cap allows. */
export const releaseQueuedFreeAuditsTask = schedules.task({
  id: "release-queued-free-audits",
  cron: "0 * * * *",
  run: async () => {
    const started = await releaseQueuedFreeAudits({
      db,
      now: new Date(),
      dailyTokenCap: getDailyTokenCap(),
      enqueue: enqueueAuditRun,
    });
    return { started: started.length };
  },
});
