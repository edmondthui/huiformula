import { getSessionUser } from "@/lib/auth/auth";
import { db } from "@/lib/db/client";
import { buildReportView, getOwnedRun } from "@/lib/report/view";

/** GET /api/runs/[runId] -> { status, tokensUsed, error?, report? }. 401 signed out, 404 unless the run is yours. */
export async function GET(req: Request, ctx: RouteContext<"/api/runs/[runId]">): Promise<Response> {
  const user = await getSessionUser(req.headers);
  if (!user) return Response.json({ error: "unauthenticated" }, { status: 401 });

  const { runId } = await ctx.params;
  const run = await getOwnedRun(db, runId, user.id);
  if (!run) return Response.json({ error: "not_found" }, { status: 404 });

  const report = run.status === "succeeded" ? await buildReportView(db, runId) : null;
  return Response.json({
    status: run.status,
    tokensUsed: run.tokensUsed,
    ...(run.status === "failed" && run.error ? { error: run.error } : {}),
    ...(report ? { report } : {}),
  });
}
