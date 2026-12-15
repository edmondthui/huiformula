import { schedules } from "@trigger.dev/sdk";
import { pruneSiteData } from "@/lib/daily/prune";
import { db } from "@/lib/db/client";

/** Daily at 03:17 UTC (off the :00/:05/:07 slots of the other schedules): data retention (site data, old free audit claims, expired sessions and verification tokens). */
export const pruneData = schedules.task({
  id: "prune-data",
  cron: "17 3 * * *",
  run: async () => pruneSiteData(db, new Date()),
});
