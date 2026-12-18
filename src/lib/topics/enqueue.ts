import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import { and, count, eq, gt, inArray, isNull } from "drizzle-orm";
import { getActiveKey } from "@/lib/ai/credentials";
import { getSiteEntitlementById, hasPaidAccess } from "@/lib/billing/entitlement";
import type { Db } from "@/lib/db/client";
import { runs, sites } from "@/lib/db/schema";
import { TOPICS_FAILED_COPY } from "@/lib/topics/copy";
import { TOPICS_TOKEN_BUDGET } from "@/lib/topics/suggest";
import type { suggestTopicsTask } from "@/trigger/suggest-topics";

export { TOPICS_FAILED_COPY };

/**
 * Reserves the site's next topics run: a `queued` row, created at enqueue time so the site looks
 * busy while the task waits in Trigger's queue. The partial unique index
 * `runs_topics_one_active_uq` allows one queued/running topics run per site, so of two concurrent
 * reservations exactly one wins. The run id, or null when a topics run is already queued/running.
 */
export async function reserveTopicsRun(database: Db, siteId: string): Promise<string | null> {
  const [row] = await database
    .insert(runs)
    .values({ siteId, type: "topics", mode: "paid", status: "queued", tokenBudget: TOPICS_TOKEN_BUDGET, enqueuedAt: new Date() })
    .onConflictDoNothing()
    .returning({ id: runs.id });
  return row?.id ?? null;
}

/**
 * Reserves a topics run (`reserveTopicsRun`) and hands it to the `suggest-topics` task, keyed on
 * the run id (a retried hand-off of the same row runs once), then records the Trigger run id for
 * the reaper. Null when a topics run is already queued/running (nothing handed off). A failed
 * hand-off fails the reserved row with fixed copy, so it never blocks the next try, and rethrows.
 */
export async function enqueueTopics(database: Db, siteId: string, reason: "auto" | "manual"): Promise<string | null> {
  const runId = await reserveTopicsRun(database, siteId);
  if (!runId) return null;
  let handleId: string;
  try {
    const idempotencyKey = await idempotencyKeys.create(`topics:run:${runId}`, { scope: "global" });
    const handle = await tasks.trigger<typeof suggestTopicsTask>("suggest-topics", { siteId, reason, runId }, { idempotencyKey });
    handleId = handle.id;
  } catch (err) {
    await database
      .update(runs)
      .set({ status: "failed", error: TOPICS_FAILED_COPY.failed, internalError: "topics: hand-off failed", finishedAt: new Date() })
      .where(and(eq(runs.id, runId), eq(runs.status, "queued")));
    throw err;
  }
  // The task may already have claimed the row (it sets the same id); never overwrite another.
  await database.update(runs).set({ triggerRunId: handleId }).where(and(eq(runs.id, runId), isNull(runs.triggerRunId)));
  return runId;
}

/**
 * Automatic topics stop after this many failed topics runs that spent tokens (the owner's model
 * keeps failing: no structured output, schema miss, provider error). `no_key`/`over_cap` runs
 * spend nothing and never count. "Suggest more" by hand is unaffected.
 */
export const TOPICS_AUTO_MAX_SPENT_FAILURES = 3;

/**
 * Called after a daily run or an audit finishes: topics are suggested automatically until the
 * first success. Same eligibility as `proposeAfterRun` (succeeded daily run, or succeeded
 * `beta`/`paid` audit; owner with paid access; site not paused), plus the owner has a usable AI key
 * (their own, or HUI's free key) and
 * the site has no topics run that succeeded or is still queued/running (a failed one, e.g.
 * `no_key`, does not block) and fewer than `TOPICS_AUTO_MAX_SPENT_FAILURES` failed topics runs that
 * spent tokens (auto stops at the first success, so these all come after the last one). The run
 * is reserved and handed off by `enqueueTopics` (null: another topics run won the reservation).
 * Never throws; logs the error name only. True when handed off.
 */
export async function topicsAfterRun(
  database: Db,
  runId: string,
  trigger: (siteId: string) => Promise<string | null | void> = (siteId) => enqueueTopics(database, siteId, "auto"),
): Promise<boolean> {
  try {
    const [row] = await database
      .select({ siteId: runs.siteId, type: runs.type, mode: runs.mode, status: runs.status, accountId: sites.accountId, pausedAt: sites.pausedAt })
      .from(runs)
      .innerJoin(sites, eq(sites.id, runs.siteId))
      .where(eq(runs.id, runId));
    if (!row || row.status !== "succeeded" || row.pausedAt !== null) return false;
    const eligible = row.type === "daily" || (row.type === "audit" && (row.mode === "beta" || row.mode === "paid"));
    if (!eligible || !hasPaidAccess(await getSiteEntitlementById(database, row.accountId, row.siteId))) return false;
    // The owner's own key, or HUI's free key for a paying owner with none (getActiveKey).
    if (!(await getActiveKey(database, row.accountId, row.siteId))) return false;
    const [blocking] = await database
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.siteId, row.siteId), eq(runs.type, "topics"), inArray(runs.status, ["succeeded", "queued", "running"])))
      .limit(1);
    if (blocking) return false;
    const [spent] = await database
      .select({ n: count() })
      .from(runs)
      .where(and(eq(runs.siteId, row.siteId), eq(runs.type, "topics"), eq(runs.status, "failed"), gt(runs.tokensUsed, 0)));
    if ((spent?.n ?? 0) >= TOPICS_AUTO_MAX_SPENT_FAILURES) return false;
    return (await trigger(row.siteId)) !== null;
  } catch (err) {
    console.warn("topics enqueue failed", err instanceof Error ? err.name : "unknown");
    return false;
  }
}
