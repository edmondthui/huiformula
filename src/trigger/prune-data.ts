import { schedules } from "@trigger.dev/sdk";
import { pruneSiteData, shopifyDaily } from "@/lib/daily/prune";
import { db } from "@/lib/db/client";

/**
 * Daily at 03:17 UTC (off the :00/:05/:07 slots of the other schedules): data retention (site
 * data, old free audit claims, expired sessions and verification tokens, old webhook ids), then
 * the Shopify upkeep (token keepalive and a re-check of each connected store).
 */
export const pruneData = schedules.task({
  id: "prune-data",
  cron: "17 3 * * *",
  run: async () => {
    const now = new Date();
    const pruned = await pruneSiteData(db, now);
    const shopify = await shopifyDaily(db, now);
    return { ...pruned, shopify };
  },
});
