import { idempotencyKeys, schedules, tasks } from "@trigger.dev/sdk";
import { sendOverlapAlert, sweepBillingOverlaps } from "@/lib/billing/overlap";
import { refreshEndedShopifyBilling } from "@/lib/billing/shopify-billing";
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
 * `daily-run`. First it re-reads the Shopify charge of stores whose stored cycle end has passed
 * (bounded, `refreshEndedShopifyBilling`). Once a night it also ends each card plan overlapped by a Shopify charge on the same
 * tier or above (at its period end), then re-syncs every Agency account's extra-site quantity with Stripe.
 */
export const dailyLoopDispatch = schedules.task({
  id: "daily-loop-dispatch",
  cron: "7 * * * *",
  run: async () => {
    // Its own guard: nothing about Shopify's answers ever stops the daily runs.
    try {
      await refreshEndedShopifyBilling(db, new Date());
    } catch (err) {
      console.error("shopify ended-cycle sweep failed:", err instanceof Error ? err.name : "unknown error");
    }
    return dispatchDailyRuns({
      db,
      now: new Date(),
      trigger: triggerChunk,
      sweepExtraSites: async () => {
        const stripe = getStripe();
        // Its own guard: a failed overlap sweep never skips the extra-site sweep.
        try {
          await sweepBillingOverlaps(db, { stripe, alert: sendOverlapAlert });
        } catch (err) {
          console.error("billing overlap sweep failed:", err instanceof Error ? err.name : "unknown error");
        }
        return sweepAgencyExtraSites(db, { stripe });
      },
    });
  },
});
