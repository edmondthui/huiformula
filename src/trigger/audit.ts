import { AbortTaskRunError, metadata, task } from "@trigger.dev/sdk";
import { dbStepRecorder } from "@/lib/ai/run-ai-step";
import { getFreeTierConfig, getModel } from "@/lib/ai/providers";
import { executeAudit, failRunMisconfigured, isRetryableError, isSupportedRunMode, markRunAbandoned, type AuditDeps } from "@/lib/audit/pipeline";
import { fetchCwv } from "@/lib/audit/cwv";
import { crawlSite } from "@/lib/crawl/crawler";
import { db } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { notifyFreeAuditFinished } from "@/lib/free-audit/notify";
import { proposeAfterRun } from "@/lib/queue/enqueue";

const MAX_ATTEMPTS = 3;

export const auditRun = task({
  id: "audit-run",
  maxDuration: 900,
  retry: { maxAttempts: MAX_ATTEMPTS, factor: 2, minTimeoutInMs: 1_000, maxTimeoutInMs: 30_000, randomize: true },
  // Covers timeouts / crashes / exhausted retries: never leave the run queued or running.
  onFailure: async ({ payload }: { payload: { runId: string } }) => {
    await markRunAbandoned(db, payload.runId);
    // Final failure (abort or exhausted retries): tell the free-audit owner. Best-effort.
    await notifyFreeAuditFinished(db, payload.runId);
  },
  run: async (payload: { runId: string }, { ctx }) => {
    const [run] = await db.select().from(runs).where(eq(runs.id, payload.runId));
    if (!run) throw new AbortTaskRunError(`run ${payload.runId} not found`);
    const now = () => new Date();
    // free and beta both run on HUI's own key (free-tier config); paid (BYOK) is not supported yet.
    if (!isSupportedRunMode(run.mode)) {
      await failRunMisconfigured(db, run.id, now, "BYOK not yet supported");
      throw new AbortTaskRunError("BYOK not yet supported");
    }

    let cfg: ReturnType<typeof getFreeTierConfig>;
    let model: ReturnType<typeof getModel>;
    try {
      cfg = getFreeTierConfig();
      model = getModel(cfg);
    } catch {
      // Never surface the error text: it may name env vars or values.
      await failRunMisconfigured(db, run.id, now);
      throw new AbortTaskRunError("Audit service misconfigured");
    }
    const deps: AuditDeps = {
      db,
      crawl: crawlSite,
      fetchCwv,
      model,
      recorder: dbStepRecorder(db),
      pagespeedKey: process.env.PAGESPEED_API_KEY || null,
      now,
      secrets: [cfg.apiKey],
      claimId: ctx.run.id,
      isFinalAttempt: ctx.attempt.number >= MAX_ATTEMPTS,
      onStage: (stage) => {
        metadata.set("stage", stage);
      },
    };
    try {
      await executeAudit(payload.runId, deps);
      await notifyFreeAuditFinished(db, payload.runId); // best-effort, never throws
      // Change proposals after a beta/paid audit of a beta owner; never throws, never fails this run.
      await proposeAfterRun(db, payload.runId);
    } catch (err) {
      // executeAudit recorded the sanitized error (status failed unless a retry is coming).
      if (isRetryableError(err)) throw err; // Trigger retries; the run stays running meanwhile.
      throw new AbortTaskRunError(err instanceof Error ? err.message : "audit failed");
    }
  },
});
