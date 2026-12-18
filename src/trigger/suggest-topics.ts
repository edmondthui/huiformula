import { AbortTaskRunError, task } from "@trigger.dev/sdk";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { TokenBudget } from "@/lib/ai/budget";
import { loadProviderConfig } from "@/lib/ai/credentials";
import { getModel } from "@/lib/ai/providers";
import { isRetryableError } from "@/lib/audit/pipeline";
import { db } from "@/lib/db/client";
import { runs, sites } from "@/lib/db/schema";
import { TOPICS_FAILED_COPY } from "@/lib/topics/copy";
import { suggestTopics } from "@/lib/topics/suggest";

const MAX_ATTEMPTS = 2;

export interface SuggestTopicsPayload {
  siteId: string;
  reason: "auto" | "manual";
  /** The `runs` row reserved at enqueue time (`reserveTopicsRun`); the task adopts it. */
  runId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validPayload = (p: unknown): p is SuggestTopicsPayload =>
  typeof p === "object" &&
  p !== null &&
  typeof (p as SuggestTopicsPayload).siteId === "string" &&
  UUID.test((p as SuggestTopicsPayload).siteId) &&
  typeof (p as SuggestTopicsPayload).runId === "string" &&
  UUID.test((p as SuggestTopicsPayload).runId) &&
  ((p as SuggestTopicsPayload).reason === "auto" || (p as SuggestTopicsPayload).reason === "manual");

const active = inArray(runs.status, ["queued", "running"]);
/** The reserved row, while it is still queued/running for this site. */
const reservedRow = (p: SuggestTopicsPayload) => and(eq(runs.id, p.runId), eq(runs.siteId, p.siteId), eq(runs.type, "topics"), active);

/**
 * Claims the reserved row for this Trigger run (a retry re-claims the same row): running, with
 * this run's id, started_at kept from the first attempt. False when the row is gone or already
 * finished (failed by the reaper, a hand-off failure, or an earlier attempt).
 */
async function claimRun(p: SuggestTopicsPayload, triggerRunId: string): Promise<boolean> {
  const claimed = await db
    .update(runs)
    .set({ status: "running", claimedBy: triggerRunId, triggerRunId, error: null, finishedAt: null, startedAt: sql`coalesce(${runs.startedAt}, now())` })
    .where(reservedRow(p))
    .returning({ id: runs.id });
  return claimed.length > 0;
}

/** The owner's default model, on their own key (never HUI's). Null when none can be loaded. */
async function ownerModel(accountId: string, siteId: string): Promise<ReturnType<typeof getModel> | null> {
  try {
    const cfg = await loadProviderConfig(db, accountId, "default", siteId);
    return cfg ? getModel(cfg) : null;
  } catch (err) {
    // Never the message: it could carry key material.
    console.warn("topics: AI key unavailable", err instanceof Error ? err.name : "unknown");
    return null;
  }
}

/**
 * Suggests intent-tagged article topics for a site on the owner's key. Enqueued automatically
 * after a run until the first success (`topicsAfterRun`) or by hand; either way the `runs` row is
 * reserved `queued` at enqueue time and this task adopts it (`payload.runId`). A row that is no
 * longer queued/running ends the task without an AI call. Any outcome other than `ran` stores the
 * run `failed` with fixed copy, so the automatic trigger fires again after the next run.
 */
export const suggestTopicsTask = task({
  id: "suggest-topics",
  machine: "small-1x",
  maxDuration: 300,
  queue: { name: "suggest-topics", concurrencyLimit: 5 },
  retry: { maxAttempts: MAX_ATTEMPTS, factor: 2, minTimeoutInMs: 5_000, maxTimeoutInMs: 60_000, randomize: true },
  // Timeout, crash or retries exhausted: never leave the topics run looking busy.
  onFailure: async ({ payload, ctx }: { payload: unknown; ctx: { run: { id: string } } }) => {
    const where: SQL | undefined = validPayload(payload) ? reservedRow(payload) : and(eq(runs.triggerRunId, ctx.run.id), eq(runs.type, "topics"), active);
    await db
      .update(runs)
      .set({ status: "failed", error: TOPICS_FAILED_COPY.failed, internalError: "task failed: timeout, crash or retries exhausted", finishedAt: new Date() })
      .where(where);
  },
  run: async (payload: SuggestTopicsPayload, { ctx }) => {
    if (!validPayload(payload)) throw new AbortTaskRunError("invalid payload");
    const [site] = await db.select({ accountId: sites.accountId, pausedAt: sites.pausedAt }).from(sites).where(eq(sites.id, payload.siteId));
    if (!site) throw new AbortTaskRunError("site not found");
    // A paused site (over the plan's site limit) gets no topics runs: fail the reserved row (it must
    // not stay queued and block the site) and end cleanly.
    if (site.pausedAt) {
      await db
        .update(runs)
        .set({ status: "failed", error: TOPICS_FAILED_COPY.failed, internalError: "topics: site paused", finishedAt: new Date() })
        .where(reservedRow(payload));
      return { skipped: "paused" as const };
    }
    if (!(await claimRun(payload, ctx.run.id))) return { skipped: "not_claimed" as const };
    const runId = payload.runId;
    try {
      const [run] = await db.select({ tokenBudget: runs.tokenBudget, tokensUsed: runs.tokensUsed }).from(runs).where(eq(runs.id, runId));
      const { outcome, inserted } = await suggestTopics(db, {
        siteId: payload.siteId,
        accountId: site.accountId,
        runId,
        // What an earlier attempt spent counts.
        budget: new TokenBudget(run.tokenBudget, run.tokensUsed),
        model: await ownerModel(site.accountId, payload.siteId),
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
