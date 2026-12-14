import { idempotencyKeys, schedules, tasks } from "@trigger.dev/sdk";
import { sweepAgencyExtraSites } from "@/lib/billing/site-limit";
import { getStripe } from "@/lib/billing/stripe";
import { dailyRunKeyName, dispatchDailyRuns, type DueDailyRun } from "@/lib/daily/dispatch";
import { db } from "@/lib/db/client";
import type { dailyRun } from "@/trigger/daily-run";

/** Hands one chunk to `daily-run`. The global-scoped key makes a re-dispatch of the same site and date a no-op. */
async function triggerChunk(chunk: DueDailyRun[]): Promise<void> {
  const items = await Promise.all(
    chunk.map(async (r) => ({
      payload: { runId: r.runId },
      options: { idempotencyKey: await idempotencyKeys.create(dailyRunKeyName(r.siteId, r.localDate), { scope: "global" }) },
    })),
  );
  await tasks.batchTrigger<typeof dailyRun>("daily-run", items);
}

/**
 * Hourly at :07: create today's daily run for each due site (one per local date) and hand them to
 * `daily-run`. Once a night it also re-syncs every Agency account's extra-site quantity with Stripe.
 */
export const dailyLoopDispatch = schedules.task({
  id: "daily-loop-dispatch",
  cron: "7 * * * *",
  run: async () =>
    dispatchDailyRuns({
      db,
      now: new Date(),
      trigger: triggerChunk,
      sweepExtraSites: () => sweepAgencyExtraSites(db, { stripe: getStripe() }),
    }),
});
