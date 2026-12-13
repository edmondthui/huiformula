import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import type { auditRun } from "@/trigger/audit";

/**
 * Hands a run to the Trigger.dev `audit-run` task. The key is GLOBAL-scoped (a raw string would be
 * scoped to the parent run when called from inside a task), so the API route and the hourly
 * release dedupe against each other and a retried hand-off never double-runs.
 */
export async function enqueueAuditRun(runId: string): Promise<void> {
  const idempotencyKey = await idempotencyKeys.create(runId, { scope: "global" });
  await tasks.trigger<typeof auditRun>("audit-run", { runId }, { idempotencyKey });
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
