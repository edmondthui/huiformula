import { tasks } from "@trigger.dev/sdk";
import type { auditRun } from "@/trigger/audit";

/** Hands a run to the Trigger.dev `audit-run` task. The run id is the idempotency key, so a retried hand-off never double-runs. */
export async function enqueueAuditRun(runId: string): Promise<void> {
  await tasks.trigger<typeof auditRun>("audit-run", { runId }, { idempotencyKey: runId });
}

const DEFAULT_DAILY_TOKEN_CAP = 1_000_000;

/** Global daily platform token cap for free audits (env HUI_FREE_DAILY_TOKEN_CAP, read lazily). */
export function getDailyTokenCap(): number {
  const n = Number(process.env.HUI_FREE_DAILY_TOKEN_CAP);
  return Number.isFinite(n) && n >= 0 && process.env.HUI_FREE_DAILY_TOKEN_CAP ? Math.floor(n) : DEFAULT_DAILY_TOKEN_CAP;
}
