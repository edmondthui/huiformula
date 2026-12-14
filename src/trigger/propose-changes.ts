import { AbortTaskRunError, task } from "@trigger.dev/sdk";
import { and, eq, inArray } from "drizzle-orm";
import { isRetryableError } from "@/lib/audit/pipeline";
import { manualConnector } from "@/lib/connectors/manual";
import { connectorForSite, livePageFetcher } from "@/lib/connectors/registry";
import { db } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";
import { proposeChanges } from "@/lib/queue/propose";

const MAX_ATTEMPTS = 2;
export const PROPOSAL_TOKEN_BUDGET = 120_000;
export const PROPOSAL_FAILED_MESSAGE = "HUI couldn't finish proposing changes for this site.";

export interface ProposeChangesPayload {
  siteId: string;
  sourceRunId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validPayload = (p: unknown): p is ProposeChangesPayload =>
  typeof p === "object" &&
  p !== null &&
  typeof (p as ProposeChangesPayload).siteId === "string" &&
  typeof (p as ProposeChangesPayload).sourceRunId === "string" &&
  UUID.test((p as ProposeChangesPayload).siteId) &&
  UUID.test((p as ProposeChangesPayload).sourceRunId);

/** The `runs` row of this Trigger run (a retry reuses the first attempt's row). */
async function proposalRun(siteId: string, triggerRunId: string): Promise<string> {
  const [existing] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.triggerRunId, triggerRunId), eq(runs.type, "proposal")));
  const at = new Date();
  if (existing) {
    await db.update(runs).set({ status: "running", error: null, finishedAt: null }).where(eq(runs.id, existing.id));
    return existing.id;
  }
  const [row] = await db
    .insert(runs)
    .values({
      siteId,
      type: "proposal",
      mode: "paid",
      status: "running",
      tokenBudget: PROPOSAL_TOKEN_BUDGET,
      triggerRunId,
      claimedBy: triggerRunId,
      startedAt: at,
      enqueuedAt: at,
    })
    .returning({ id: runs.id });
  return row.id;
}

/**
 * Turns a succeeded daily run's or audit's findings into change items (Task 10; AI items in
 * Task 11). Enqueued with the idempotency key `propose:{sourceRunId}`, so one run per source run.
 */
export const proposeChangesTask = task({
  id: "propose-changes",
  machine: "small-1x",
  maxDuration: 900,
  queue: { name: "propose-changes", concurrencyLimit: 5 },
  retry: { maxAttempts: MAX_ATTEMPTS, factor: 2, minTimeoutInMs: 5_000, maxTimeoutInMs: 60_000, randomize: true },
  // Timeout, crash or retries exhausted: never leave the proposal run looking busy.
  onFailure: async ({ ctx }: { ctx: { run: { id: string } } }) => {
    await db
      .update(runs)
      .set({ status: "failed", error: PROPOSAL_FAILED_MESSAGE, internalError: "task failed: timeout, crash or retries exhausted", finishedAt: new Date() })
      .where(and(eq(runs.triggerRunId, ctx.run.id), eq(runs.type, "proposal"), inArray(runs.status, ["queued", "running"])));
  },
  run: async (payload: ProposeChangesPayload, { ctx }) => {
    if (!validPayload(payload)) throw new AbortTaskRunError("invalid payload");
    const proposalRunId = await proposalRun(payload.siteId, ctx.run.id);
    try {
      const result = await proposeChanges(
        db,
        { siteId: payload.siteId, sourceRunId: payload.sourceRunId, proposalRunId },
        {
          connector: () => connectorForSite(db, payload.siteId),
          pageReader: manualConnector(livePageFetcher()),
        },
      );
      await db.update(runs).set({ status: "succeeded", finishedAt: new Date() }).where(eq(runs.id, proposalRunId));
      return {
        created: result.created.length,
        autoApproved: result.autoApproved.length,
        verified: result.verified,
        ai: result.ai,
      };
    } catch (err) {
      const name = err instanceof Error ? err.name : "unknown";
      await db.update(runs).set({ internalError: `proposal failed: ${name}` }).where(eq(runs.id, proposalRunId));
      if (isRetryableError(err)) throw err;
      throw new AbortTaskRunError(name);
    }
  },
});
