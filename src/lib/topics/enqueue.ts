import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import { and, eq, inArray } from "drizzle-orm";
import { getAccountEntitlementById, hasPaidAccess } from "@/lib/billing/entitlement";
import type { Db } from "@/lib/db/client";
import { aiCredentials, runs, sites } from "@/lib/db/schema";
import type { TopicsOutcome } from "@/lib/topics/suggest";
import type { suggestTopicsTask } from "@/trigger/suggest-topics";

/** Fixed, owner-facing copy for a topics run that ended without suggestions (never provider text). */
export const TOPICS_FAILED_COPY: Record<Exclude<TopicsOutcome, "ran">, string> = {
  no_key: "Add your AI key in Settings to get topic suggestions.",
  over_cap: "Your monthly AI token cap is reached. Topics will be suggested again next month or when you raise the cap.",
  budget_hit: "Topic suggestions stopped at their token budget. Try again.",
  failed: "Topic suggestions didn't finish. Try again.",
};

/** Hands a site to the `suggest-topics` task. The global key lives one hour: a double submit runs once. */
export async function enqueueTopics(siteId: string, reason: "auto" | "manual", key: string): Promise<void> {
  const idempotencyKey = await idempotencyKeys.create(key, { scope: "global" });
  await tasks.trigger<typeof suggestTopicsTask>("suggest-topics", { siteId, reason }, { idempotencyKey, idempotencyKeyTTL: "1h" });
}

/**
 * Called after a daily run or an audit finishes: topics are suggested automatically until the
 * first success. Same eligibility as `proposeAfterRun` (succeeded daily run, or succeeded
 * `beta`/`paid` audit; owner with paid access; site not paused), plus the owner has an AI key and
 * the site has no topics run that succeeded or is still queued/running (a failed one, e.g.
 * `no_key`, does not block). Never throws; logs the error name only. True when handed off.
 */
export async function topicsAfterRun(
  database: Db,
  runId: string,
  trigger: (siteId: string) => Promise<void> = (siteId) => enqueueTopics(siteId, "auto", `topics:auto:${siteId}`),
): Promise<boolean> {
  try {
    const [row] = await database
      .select({ siteId: runs.siteId, type: runs.type, mode: runs.mode, status: runs.status, accountId: sites.accountId, pausedAt: sites.pausedAt })
      .from(runs)
      .innerJoin(sites, eq(sites.id, runs.siteId))
      .where(eq(runs.id, runId));
    if (!row || row.status !== "succeeded" || row.pausedAt !== null) return false;
    const eligible = row.type === "daily" || (row.type === "audit" && (row.mode === "beta" || row.mode === "paid"));
    if (!eligible || !hasPaidAccess(await getAccountEntitlementById(database, row.accountId))) return false;
    const [cred] = await database.select({ id: aiCredentials.accountId }).from(aiCredentials).where(eq(aiCredentials.accountId, row.accountId));
    if (!cred) return false;
    const [blocking] = await database
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.siteId, row.siteId), eq(runs.type, "topics"), inArray(runs.status, ["succeeded", "queued", "running"])))
      .limit(1);
    if (blocking) return false;
    await trigger(row.siteId);
    return true;
  } catch (err) {
    console.warn("topics enqueue failed", err instanceof Error ? err.name : "unknown");
    return false;
  }
}
