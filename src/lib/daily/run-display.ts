import type { RunStatus } from "@/lib/db/schema";

/**
 * Shown as the run's reason when its site was paused (over the plan's site limit) at the moment it
 * would have started. Used by daily runs and paid audits alike.
 */
export const PAUSED_RUN_MESSAGE = "Skipped: this site is paused because it is over your plan's site limit.";
export const DAILY_RUN_PAUSED_MESSAGE = PAUSED_RUN_MESSAGE;

/** A run's status as the owner sees it: a run refused because its site was paused is "skipped", not "succeeded". */
export type DisplayRunStatus = RunStatus | "skipped";

/**
 * A run (daily or paid audit) that ended without running because its site was paused. It is stored
 * as `succeeded` (nothing failed, nothing to retry) with `PAUSED_RUN_MESSAGE` as its reason, and has
 * no readout or report.
 */
export function isSkippedRun(run: { status: RunStatus; error: string | null }): boolean {
  return run.status === "succeeded" && run.error === PAUSED_RUN_MESSAGE;
}

export function displayRunStatus(run: { status: RunStatus; error: string | null }): DisplayRunStatus {
  return isSkippedRun(run) ? "skipped" : run.status;
}
