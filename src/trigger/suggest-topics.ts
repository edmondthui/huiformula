import { AbortTaskRunError, task } from "@trigger.dev/sdk";
import { and, eq, inArray } from "drizzle-orm";
import { TokenBudget } from "@/lib/ai/budget";
import { loadProviderConfig } from "@/lib/ai/credentials";
import { getModel } from "@/lib/ai/providers";
import { isRetryableError } from "@/lib/audit/pipeline";
import { db } from "@/lib/db/client";
import { runs, sites } from "@/lib/db/schema";
import { TOPICS_FAILED_COPY } from "@/lib/topics/enqueue";
import { suggestTopics, TOPICS_TOKEN_BUDGET } from "@/lib/topics/suggest";

const MAX_ATTEMPTS = 2;

export interface SuggestTopicsPayload {
  siteId: string;
  reason: "auto" | "manual";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validPayload = (p: unknown): p is SuggestTopicsPayload =>
  typeof p === "object" &&
  p !== null &&
  typeof (p as SuggestTopicsPayload).siteId === "string" &&
  UUID.test((p as SuggestTopicsPayload).siteId) &&
  ((p as SuggestTopicsPayload).reason === "auto" || (p as SuggestTopicsPayload).reason === "manual");

/** The `runs` row of this Trigger run (a retry reuses the first attempt's row). */
async function topicsRun(siteId: string, triggerRunId: string): Promise<string> {
  const [existing] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.triggerRunId, triggerRunId), eq(runs.type, "topics")));
  const at = new Date();
  if (existing) {
    await db.update(runs).set({ status: "running", error: null, finishedAt: null }).where(eq(runs.id, existing.id));
    return existing.id;
  }
  const [row] = await db
    .insert(runs)
    .values({
      siteId,
      type: "topics",
      mode: "paid",
      status: "running",
      tokenBudget: TOPICS_TOKEN_BUDGET,
      triggerRunId,
      claimedBy: triggerRunId,
      startedAt: at,
      enqueuedAt: at,
    })
    .returning({ id: runs.id });
  return row.id;
}

/** The owner's default model, on their own key (never HUI's). Null when none can be loaded. */
async function ownerModel(accountId: string): Promise<ReturnType<typeof getModel> | null> {
  try {
    const cfg = await loadProviderConfig(db, accountId, "default");
    return cfg ? getModel(cfg) : null;
  } catch (err) {
    // Never the message: it could carry key material.
    console.warn("topics: AI key unavailable", err instanceof Error ? err.name : "unknown");
    return null;
  }
}

/**
 * Suggests intent-tagged article topics for a site on the owner's key. Enqueued automatically
 * after a run until the first success (`topicsAfterRun`) or by hand. Any outcome other than `ran`
 * stores the run `failed` with fixed copy, so the automatic trigger fires again after the next run.
 */
export const suggestTopicsTask = task({
  id: "suggest-topics",
  machine: "small-1x",
  maxDuration: 300,
  queue: { name: "suggest-topics", concurrencyLimit: 5 },
  retry: { maxAttempts: MAX_ATTEMPTS, factor: 2, minTimeoutInMs: 5_000, maxTimeoutInMs: 60_000, randomize: true },
  // Timeout, crash or retries exhausted: never leave the topics run looking busy.
  onFailure: async ({ ctx }: { ctx: { run: { id: string } } }) => {
    await db
      .update(runs)
      .set({ status: "failed", error: TOPICS_FAILED_COPY.failed, internalError: "task failed: timeout, crash or retries exhausted", finishedAt: new Date() })
      .where(and(eq(runs.triggerRunId, ctx.run.id), eq(runs.type, "topics"), inArray(runs.status, ["queued", "running"])));
  },
  run: async (payload: SuggestTopicsPayload, { ctx }) => {
    if (!validPayload(payload)) throw new AbortTaskRunError("invalid payload");
    const [site] = await db.select({ accountId: sites.accountId, pausedAt: sites.pausedAt }).from(sites).where(eq(sites.id, payload.siteId));
    if (!site) throw new AbortTaskRunError("site not found");
    // A paused site (over the plan's site limit) gets no topics runs: end cleanly, no run row.
    if (site.pausedAt) return { skipped: "paused" as const };
    const runId = await topicsRun(payload.siteId, ctx.run.id);
    try {
      const [run] = await db.select({ tokenBudget: runs.tokenBudget, tokensUsed: runs.tokensUsed }).from(runs).where(eq(runs.id, runId));
      const { outcome, inserted } = await suggestTopics(db, {
        siteId: payload.siteId,
        accountId: site.accountId,
        runId,
        // What an earlier attempt spent counts.
        budget: new TokenBudget(run.tokenBudget, run.tokensUsed),
        model: await ownerModel(site.accountId),
      });
      const finishedAt = new Date();
      if (outcome === "ran") {
        await db.update(runs).set({ status: "succeeded", finishedAt }).where(eq(runs.id, runId));
      } else {
        await db
          .update(runs)
          .set({ status: "failed", error: TOPICS_FAILED_COPY[outcome], internalError: `topics: ${outcome}`, finishedAt })
          .where(eq(runs.id, runId));
      }
      return { outcome, inserted };
    } catch (err) {
      const name = err instanceof Error ? err.name : "unknown";
      await db.update(runs).set({ internalError: `topics failed: ${name}` }).where(eq(runs.id, runId));
      if (isRetryableError(err)) throw err;
      throw new AbortTaskRunError(name);
    }
  },
});
