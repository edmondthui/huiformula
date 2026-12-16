import { schedules } from "@trigger.dev/sdk";
import { pruneSiteData, shopifyDaily } from "@/lib/daily/prune";
import { db } from "@/lib/db/client";
import { errName } from "@/lib/err-name";

/**
 * Daily at 03:17 UTC (off the :00/:05/:07 slots of the other schedules): data retention (site
 * data, old free audit claims, expired sessions and verification tokens, old webhook ids), then
 * the Shopify upkeep (token keepalive and a re-check of each connected store). A failed prune
 * doesn't skip the upkeep (a store's refresh token must not run out); the run still fails after
 * it, so the failure shows.
 */
export const pruneData = schedules.task({
  id: "prune-data",
  cron: "17 3 * * *",
  run: async () => {
    const now = new Date();
    let pruned: Awaited<ReturnType<typeof pruneSiteData>>;
    try {
      pruned = await pruneSiteData(db, now);
    } catch (err) {
      console.error(`prune-data: pruning failed (${errName(err)}); running the Shopify upkeep anyway`);
      try {
        await shopifyDaily(db, now);
      } catch (upkeepErr) {
        // Logged, not thrown: the run fails with the prune's error, which came first.
        console.error(`prune-data: the Shopify upkeep failed too (${errName(upkeepErr)})`);
      }
      throw err;
    }
    const shopify = await shopifyDaily(db, now);
    return { ...pruned, shopify };
  },
});
