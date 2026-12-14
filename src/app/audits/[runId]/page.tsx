import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { Suspense } from "react";
import { AuditProgress } from "@/components/audit-progress";
import { ReportView } from "@/components/report/report-view";
import { getSessionUser } from "@/lib/auth/auth";
import { isSkippedRun } from "@/lib/daily/run-display";
import { db } from "@/lib/db/client";
import { realtimeForRun } from "@/lib/realtime/token";
import { buildReportView, getOwnedRun } from "@/lib/report/view";
import { PAGE_PAD } from "@/components/ui/page-spacing";

// Session, DB and params are all request-time data: read only inside this component, under <Suspense>.
async function AuditContent({ params }: { params: Promise<{ runId: string }> }) {
  const { runId } = await params;
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(`/audits/${runId}`)}`);

  const run = await getOwnedRun(db, runId, user.id);
  if (!run) notFound();

  // A paid audit skipped because its site was paused has no report: say so, never "loading".
  const skipped = isSkippedRun(run);
  if (run.status === "succeeded" && !skipped) {
    const report = await buildReportView(db, runId);
    if (report) return <ReportView report={report} />;
  }
  const live = run.status === "queued" || run.status === "running";
  const realtime = live ? await realtimeForRun(run.triggerRunId) : null;
  return (
    <AuditProgress
      runId={runId}
      domain={run.domain}
      siteUrl={run.siteUrl}
      mode={run.mode}
      initialStatus={skipped ? "skipped" : run.status}
      initialError={run.error}
      realtime={realtime}
    />
  );
}

export default function AuditPage(props: PageProps<"/audits/[runId]">) {
  return (
    <main className={`mx-auto w-full max-w-3xl flex-1 ${PAGE_PAD}`}>
      <Suspense fallback={<p role="status" className="text-muted-foreground">Loading your audit.</p>}>
        <AuditContent params={props.params} />
      </Suspense>
    </main>
  );
}
