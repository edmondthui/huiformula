import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { AuditProgress } from "@/components/audit-progress";
import { ReportView } from "@/components/report/report-view";
import { getSessionUser } from "@/lib/auth/auth";
import { getSiteEntitlement, hasPaidAccess } from "@/lib/billing/entitlement";
import { signedInPlanDestination } from "@/lib/billing/plan-destination";
import { isSkippedRun } from "@/lib/daily/run-display";
import { db } from "@/lib/db/client";
import { realtimeForRun } from "@/lib/realtime/token";
import { buildReportView, getOwnedRun } from "@/lib/report/view";

/**
 * One audit run: its report once it succeeded, otherwise its live progress. Shared by the
 * standalone /audits/[runId] page and the in-dashboard /sites/[siteId]/audits/[runId] page.
 * With `siteId`, a run of another site answers 404 so the URL can't mix two sites.
 * Session, DB and params are request-time data: render only under <Suspense>.
 */
export async function AuditContent({ runId, siteId, path }: { runId: string; siteId?: string; path: string }) {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(path)}`);

  const run = await getOwnedRun(db, runId, user.id);
  if (!run || (siteId !== undefined && run.siteId !== siteId)) notFound();

  // A paid audit skipped because its site was paused has no report: say so, never "loading".
  const skipped = isSkippedRun(run);
  const status = skipped ? "skipped" : run.status;
  if (run.status === "succeeded" && !skipped) {
    const [report, entitlement] = await Promise.all([buildReportView(db, runId), getSiteEntitlement(db, user, run.siteId)]);
    const fixesHref = hasPaidAccess(entitlement) ? `/sites/${run.siteId}/queue` : null;
    // Only a report without paid access has the plan link.
    const destination = report && !fixesHref ? await signedInPlanDestination(db, user.id) : undefined;
    // Only the site's owner reaches this view (getOwnedRun above), so Settings is theirs to open.
    if (report) return <ReportView report={report} fixesHref={fixesHref} settingsHref={`/sites/${run.siteId}/settings`} destination={destination} />;
  }
  const live = run.status === "queued" || run.status === "running";
  const realtime = live ? await realtimeForRun(run.triggerRunId) : null;
  return (
    <AuditProgress
      runId={runId}
      domain={run.domain}
      siteUrl={run.siteUrl}
      mode={run.mode}
      initialStatus={status}
      initialError={run.error}
      realtime={realtime}
      plansHref={status === "skipped" ? (await signedInPlanDestination(db, user.id)).href : undefined}
    />
  );
}
