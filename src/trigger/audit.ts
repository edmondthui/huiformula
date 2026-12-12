import { AbortTaskRunError, task } from "@trigger.dev/sdk";
import { dbStepRecorder } from "@/lib/ai/run-ai-step";
import { getFreeTierConfig, getModel } from "@/lib/ai/providers";
import { executeAudit, isRetryableError, type AuditDeps } from "@/lib/audit/pipeline";
import { fetchCwv } from "@/lib/audit/cwv";
import { crawlSite } from "@/lib/crawl/crawler";
import { db } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";
import { eq } from "drizzle-orm";

export const auditRun = task({
  id: "audit-run",
  maxDuration: 900,
  retry: { maxAttempts: 3, factor: 2, minTimeoutInMs: 1_000, maxTimeoutInMs: 30_000, randomize: true },
  run: async (payload: { runId: string }) => {
    const [run] = await db.select().from(runs).where(eq(runs.id, payload.runId));
    if (!run) throw new AbortTaskRunError(`run ${payload.runId} not found`);
    if (run.mode !== "free") throw new AbortTaskRunError("BYOK not yet supported");

    const cfg = getFreeTierConfig();
    const deps: AuditDeps = {
      db,
      crawl: crawlSite,
      fetchCwv,
      model: getModel(cfg),
      recorder: dbStepRecorder(db),
      pagespeedKey: process.env.PAGESPEED_API_KEY || null,
      now: () => new Date(),
      secrets: [cfg.apiKey],
    };
    try {
      await executeAudit(payload.runId, deps);
    } catch (err) {
      // executeAudit has already marked the run failed with a sanitized error.
      if (isRetryableError(err)) throw err; // Trigger retries; the next attempt resets status to running.
      throw new AbortTaskRunError(err instanceof Error ? err.message : "audit failed");
    }
  },
});
