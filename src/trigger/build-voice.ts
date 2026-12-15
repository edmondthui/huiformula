import { AbortTaskRunError, task } from "@trigger.dev/sdk";
import { and, eq, inArray } from "drizzle-orm";
import { TokenBudget } from "@/lib/ai/budget";
import { loadProviderConfig } from "@/lib/ai/credentials";
import { getModel } from "@/lib/ai/providers";
import { VOICE_TOKEN_BUDGET } from "@/lib/articles/types";
import { buildVoice, type VoiceOutcome } from "@/lib/articles/voice";
import { isRetryableError } from "@/lib/audit/pipeline";
import { db } from "@/lib/db/client";
import { runs, sites } from "@/lib/db/schema";

const MAX_ATTEMPTS = 2;

/** Fixed, owner-facing copy for a voice run that did not build a voice (never provider text). */
export const VOICE_FAILED_COPY: Record<Exclude<VoiceOutcome, "built" | "too_little_text">, string> = {
  no_key: "Add your AI key in Settings so HUI can learn your voice.",
  over_cap: "Your monthly AI token cap is reached. HUI will learn your voice when you raise the cap or next month.",
  budget_hit: "Learning your voice stopped at its token budget. Try again.",
  failed: "HUI couldn't learn your voice from your site. Try again.",
};

export interface BuildVoicePayload {
  siteId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validPayload = (p: unknown): p is BuildVoicePayload =>
  typeof p === "object" && p !== null && typeof (p as BuildVoicePayload).siteId === "string" && UUID.test((p as BuildVoicePayload).siteId);

/** The `runs` row of this Trigger run (a retry reuses the first attempt's row). */
async function voiceRun(siteId: string, triggerRunId: string): Promise<string> {
  const [existing] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.triggerRunId, triggerRunId), eq(runs.type, "voice")));
  const at = new Date();
  if (existing) {
    await db.update(runs).set({ status: "running", error: null, finishedAt: null }).where(eq(runs.id, existing.id));
    return existing.id;
  }
  const [row] = await db
    .insert(runs)
    .values({
      siteId,
      type: "voice",
      mode: "paid",
      status: "running",
      tokenBudget: VOICE_TOKEN_BUDGET,
      triggerRunId,
      claimedBy: triggerRunId,
      startedAt: at,
      enqueuedAt: at,
    })
    .returning({ id: runs.id });
  return row.id;
}

/** The owner's writer model, on their own key (never HUI's). Null when none can be loaded. */
async function ownerWriterModel(accountId: string): Promise<ReturnType<typeof getModel> | null> {
  try {
    const cfg = await loadProviderConfig(db, accountId, "writer");
    return cfg ? getModel(cfg) : null;
  } catch (err) {
    // Never the message: it could carry key material.
    console.warn("voice: AI key unavailable", err instanceof Error ? err.name : "unknown");
    return null;
  }
}

/**
 * Learns a site's writing voice from its own crawled pages, once, on the owner's key. Any outcome
 * other than `built` / `too_little_text` stores the run `failed` with fixed copy.
 */
export const buildVoiceTask = task({
  id: "build-voice",
  machine: "small-1x",
  maxDuration: 300,
  queue: { name: "build-voice", concurrencyLimit: 5 },
  retry: { maxAttempts: MAX_ATTEMPTS, factor: 2, minTimeoutInMs: 5_000, maxTimeoutInMs: 60_000, randomize: true },
  // Timeout, crash or retries exhausted: never leave the voice run looking busy.
  onFailure: async ({ ctx }: { ctx: { run: { id: string } } }) => {
    await db
      .update(runs)
      .set({ status: "failed", error: VOICE_FAILED_COPY.failed, internalError: "task failed: timeout, crash or retries exhausted", finishedAt: new Date() })
      .where(and(eq(runs.triggerRunId, ctx.run.id), eq(runs.type, "voice"), inArray(runs.status, ["queued", "running"])));
  },
  run: async (payload: BuildVoicePayload, { ctx }) => {
    if (!validPayload(payload)) throw new AbortTaskRunError("invalid payload");
    const [site] = await db.select({ accountId: sites.accountId, pausedAt: sites.pausedAt }).from(sites).where(eq(sites.id, payload.siteId));
    if (!site) throw new AbortTaskRunError("site not found");
    if (site.pausedAt) return { skipped: "paused" as const };
    const runId = await voiceRun(payload.siteId, ctx.run.id);
    try {
      const [run] = await db.select({ tokenBudget: runs.tokenBudget, tokensUsed: runs.tokensUsed }).from(runs).where(eq(runs.id, runId));
      const outcome = await buildVoice(db, {
        siteId: payload.siteId,
        accountId: site.accountId,
        runId,
        // What an earlier attempt spent counts.
        budget: new TokenBudget(run.tokenBudget, run.tokensUsed),
        model: await ownerWriterModel(site.accountId),
      });
      const finishedAt = new Date();
      if (outcome === "built" || outcome === "too_little_text") {
        await db.update(runs).set({ status: "succeeded", finishedAt }).where(eq(runs.id, runId));
      } else {
        await db
          .update(runs)
          .set({ status: "failed", error: VOICE_FAILED_COPY[outcome], internalError: `voice: ${outcome}`, finishedAt })
          .where(eq(runs.id, runId));
      }
      return { outcome };
    } catch (err) {
      const name = err instanceof Error ? err.name : "unknown";
      await db.update(runs).set({ internalError: `voice failed: ${name}` }).where(eq(runs.id, runId));
      if (isRetryableError(err)) throw err;
      throw new AbortTaskRunError(name);
    }
  },
});
