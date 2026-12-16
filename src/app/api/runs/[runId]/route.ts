import { getSessionUser } from "@/lib/auth/auth";
import { displayRunStatus, isSkippedRun } from "@/lib/daily/run-display";
import { db } from "@/lib/db/client";
import { realtimeForRun } from "@/lib/realtime/token";
import { buildReportView, getOwnedRun } from "@/lib/report/view";

/**
 * GET /api/runs/[runId] -> { status, tokensUsed, realtime, error?, report? }. `realtime` is a
 * read-only per-run token or null; `?realtime=0` skips minting one (a Trigger.dev API call), for
 * callers that only want the status. 401 signed out, 404 unless the run is yours.
 */
export async function GET(req: Request, ctx: RouteContext<"/api/runs/[runId]">): Promise<Response> {
  const user = await getSessionUser(req.headers);
  if (!user) return Response.json({ error: "unauthenticated" }, { status: 401 });

  const { runId } = await ctx.params;
  const run = await getOwnedRun(db, runId, user.id);
  if (!run) return Response.json({ error: "not_found" }, { status: 404 });

  // A paid audit skipped because its site was paused: status "skipped" with its reason, no report.
  const skipped = isSkippedRun(run);
  const report = run.status === "succeeded" && !skipped ? await buildReportView(db, runId) : null;
  // Only reached for the owner (getOwnedRun above); finished runs have nothing left to stream.
  const wantsRealtime = new URL(req.url).searchParams.get("realtime") !== "0";
  const realtime = wantsRealtime && (run.status === "queued" || run.status === "running") ? await realtimeForRun(run.triggerRunId) : null;
  return Response.json({
    status: displayRunStatus(run),
    tokensUsed: run.tokensUsed,
    realtime,
    ...((run.status === "failed" || skipped) && run.error ? { error: run.error } : {}),
    ...(report ? { report } : {}),
  });
}
