import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import { eq } from "drizzle-orm";
import { db, type Db } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";
import { assertTriggerProject } from "./trigger-guard";
import type { auditRun } from "@/trigger/audit";

/**
 * Hands a run to the Trigger.dev `audit-run` task. The key is GLOBAL-scoped (a raw string would be
 * scoped to the parent run when called from inside a task), so the API route and the hourly
 * release dedupe against each other and a retried hand-off never double-runs.
 */
export async function enqueueAuditRun(runId: string, database: Db = db, opts: { fresh?: boolean } = {}): Promise<void> {
  const idempotencyKey = await idempotencyKeys.create(runId, { scope: "global" });
  if (opts.fresh) {
    // Retry of a stuck hand-off: forget the old key so Trigger creates a real new run instead of
    // returning the stuck one. Best-effort; the atomic pipeline claim keeps a double run safe.
    try {
      await idempotencyKeys.reset("audit-run", idempotencyKey);
    } catch (err) {
      console.warn("idempotency key reset failed:", err instanceof Error ? err.name : "unknown error");
    }
  }
  const handle = await tasks.trigger<typeof auditRun>("audit-run", { runId }, { idempotencyKey });
  // An idempotent re-trigger returns the same handle, so overwriting is harmless. The link powers
  // live progress only: a failure to store it must never fail the hand-off.
  try {
    await database.update(runs).set({ triggerRunId: handle.id, enqueuedAt: new Date() }).where(eq(runs.id, runId));
  } catch (err) {
    console.error("trigger_run_id update failed:", err instanceof Error ? err.name : "unknown error");
  }
}

/**
 * Website entry point: verifies the Trigger.dev key belongs to the HUI project before the first
 * trigger in this process (a wrong key "succeeds" into another project and strands the run).
 * Not for use inside a Trigger task, where the project is by definition correct.
 */
export async function enqueueAuditRunFromWeb(runId: string, database: Db = db): Promise<void> {
  await assertTriggerProject();
  await enqueueAuditRun(runId, database);
}

let warnedMissingCap = false;

/**
 * Global daily platform token cap for free audits (env HUI_FREE_DAILY_TOKEN_CAP, read lazily).
 * Fails closed: unset or not a positive integer means cap 0, so every free audit queues.
 * Warns once per process, not on every request.
 */
export function getDailyTokenCap(): number {
  const raw = process.env.HUI_FREE_DAILY_TOKEN_CAP;
  if (raw && /^\d+$/.test(raw.trim()) && Number(raw) > 0) return Number(raw);
  if (!warnedMissingCap) {
    warnedMissingCap = true;
    console.warn("HUI_FREE_DAILY_TOKEN_CAP is not set; free audits will queue");
  }
  return 0;
}
