import Link from "next/link";
import { LatestAuditCard } from "@/components/site/latest-audit";
import { DailyReadoutView, MissedRunBanner, ScoreTrend, formatDate } from "@/components/site/readout";
import { RunInProgress } from "@/components/site/run-in-progress";
import { latestAuditFor } from "@/lib/dashboard/sites";
import { requireSiteContext } from "@/lib/dashboard/site-context";
import { buildSiteView, readoutForRun } from "@/lib/daily/view";
import type { DailyReadout } from "@/lib/daily/readout-types";
import { getAccountEntitlement, hasPaidAccess } from "@/lib/billing/entitlement";
import { db } from "@/lib/db/client";
import { notFound } from "next/navigation";

export async function OverviewContent({
  params,
  searchParams,
}: {
  params: Promise<{ siteId: string }>;
  searchParams?: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const [{ siteId }, query] = await Promise.all([params, searchParams ?? Promise.resolve({} as Record<string, undefined>)]);
  const { user } = await requireSiteContext(siteId, `/sites/${siteId}`);
  const view = await buildSiteView(db, siteId, user.id, new Date(), user.email, hasPaidAccess(await getAccountEntitlement(db, user)));
  if (!view) notFound();
  const audit = await latestAuditFor(db, siteId);

  // ?run=<id> (from the Daily loop's run history) shows that run's report instead of the newest one.
  const picked = typeof query.run === "string" ? await readoutForRun(db, siteId, query.run) : null;
  const latestRun = view.latestRun ?? null;
  const active = latestRun && (latestRun.status === "queued" || latestRun.status === "running") ? latestRun.status : null;
  // The newest run failed after the last report: say so above the (older) report.
  const failedLatest = latestRun?.status === "failed" && latestRun.localDate !== view.latestReadout?.localDate ? latestRun : null;

  return (
    <div className="space-y-6">
      {view.missedRun ? <MissedRunBanner missedRun={view.missedRun} /> : null}
      {active && !picked ? <RunInProgress status={active} /> : null}
      {failedLatest && !view.missedRun && !picked ? (
        <p role="alert" className="rounded-xl border border-destructive/40 bg-destructive/5 px-5 py-4 text-sm">
          <span className="font-medium">The daily check on {formatDate(failedLatest.localDate)} failed.</span>{" "}
          {failedLatest.error ?? "Nothing was changed on your site."}
        </p>
      ) : null}
      <LatestAuditCard audit={audit} />
      {picked ? (
        <DailyReport readout={picked} siteId={siteId} isLatest={picked.localDate === view.latestReadout?.localDate} />
      ) : view.latestReadout ? (
        <DailyReport readout={view.latestReadout} siteId={siteId} isLatest />
      ) : active ? null : (
        <p className="rounded-xl border bg-card px-5 py-4 text-sm text-muted-foreground">
          {view.dailyEnabled ? "No daily readout yet. The first one appears after the next scheduled run." : "Daily checks are not turned on for this site."}
        </p>
      )}
      <ScoreTrend trend={view.scoreTrend} />
    </div>
  );
}

function DailyReport({ readout, siteId, isLatest }: { readout: DailyReadout; siteId: string; isLatest: boolean }) {
  return (
    <section id="daily-report" aria-labelledby="daily-report-heading" className="scroll-mt-6 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="daily-report-heading" className="font-heading text-lg font-semibold">
          {isLatest ? "Latest daily report" : `Daily report, ${formatDate(readout.localDate)}`}
        </h2>
        {isLatest ? (
          <Link href={`/sites/${siteId}/loop`} className="text-sm text-primary underline-offset-4 hover:underline">
            Run history
          </Link>
        ) : (
          <Link href={`/sites/${siteId}`} className="text-sm text-primary underline-offset-4 hover:underline">
            Back to latest
          </Link>
        )}
      </div>
      <DailyReadoutView readout={readout} />
    </section>
  );
}
