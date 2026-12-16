import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import { eq } from "drizzle-orm";
import { db as defaultDb, type Db } from "@/lib/db/client";
import { getSiteEntitlementById, hasPaidAccess } from "@/lib/billing/entitlement";
import { changeItems, runs, sites } from "@/lib/db/schema";
import type { changeItem } from "@/trigger/change-item";
import type { proposeChangesTask } from "@/trigger/propose-changes";

export const changeItemKeyName = (itemId: string, action: "apply" | "undo", updatedAt: Date) =>
  `change:${itemId}:${action}:${updatedAt.getTime()}`;

/**
 * Hands one item to the `change-item` task. The global idempotency key includes the item's
 * `updatedAt`, so a double submit of the same approval (or undo request) runs once, while a
 * later undo or a re-approval after Refresh gets a run of its own. `concurrencyKey` = site:
 * one write at a time per site. Throws when the item is gone or the hand-off fails.
 */
export async function enqueueChangeItem(itemId: string, action: "apply" | "undo", database: Db = defaultDb): Promise<void> {
  const [item] = await database
    .select({ siteId: changeItems.siteId, updatedAt: changeItems.updatedAt })
    .from(changeItems)
    .where(eq(changeItems.id, itemId));
  if (!item) throw new Error("change item not found");
  const idempotencyKey = await idempotencyKeys.create(changeItemKeyName(itemId, action, item.updatedAt), { scope: "global" });
  await tasks.trigger<typeof changeItem>("change-item", { itemId, action }, { idempotencyKey, concurrencyKey: item.siteId });
}

export const proposeKeyName = (sourceRunId: string) => `propose:${sourceRunId}`;

/** Hands a succeeded run to the `propose-changes` task; one proposal run per source run. */
export async function enqueueProposals(siteId: string, sourceRunId: string): Promise<void> {
  const idempotencyKey = await idempotencyKeys.create(proposeKeyName(sourceRunId), { scope: "global" });
  await tasks.trigger<typeof proposeChangesTask>("propose-changes", { siteId, sourceRunId }, { idempotencyKey });
}

export const proposeNowKeyName = (sourceRunId: string) => `propose:${sourceRunId}:now`;

/**
 * "Propose fixes now" (Ruling P3): the same task on the same source run, under its own key so it
 * isn't swallowed by the automatic run's key. The key lives one hour, so a double submit (or a
 * second click within the hour) runs once.
 */
export async function enqueueProposalsNow(siteId: string, sourceRunId: string): Promise<void> {
  const idempotencyKey = await idempotencyKeys.create(proposeNowKeyName(sourceRunId), { scope: "global" });
  await tasks.trigger<typeof proposeChangesTask>("propose-changes", { siteId, sourceRunId }, { idempotencyKey, idempotencyKeyTTL: "1h" });
}

/**
 * Called after a daily run or an audit finishes: proposals follow a succeeded daily run or a
 * succeeded `beta`/`paid` audit of an owner with paid access (subscription or beta), on a site that
 * is not paused (over the plan's site limit: no automatic work). Never throws (the source run must not fail
 * because of it); logs the error name only. True when the hand-off was made.
 */
export async function proposeAfterRun(
  database: Db,
  runId: string,
  trigger: (siteId: string, sourceRunId: string) => Promise<void> = enqueueProposals,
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
    await trigger(row.siteId, runId);
    return true;
  } catch (err) {
    console.warn("proposal enqueue failed", err instanceof Error ? err.name : "unknown");
    return false;
  }
}
