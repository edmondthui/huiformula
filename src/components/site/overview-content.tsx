import { CalendarClock, ChevronRight, Inbox, TrendingUp } from "lucide-react";
import Link from "next/link";
import { EmptyState, Notice, PANEL, TEXT_LINK } from "@/components/app/ui";
import { LatestAuditCard } from "@/components/site/latest-audit";
import { DailyReadoutView, MissedRunBanner, ScoreTrend, formatDate } from "@/components/site/readout";
import { RunInProgress } from "@/components/site/run-in-progress";
import { SearchTrafficChart } from "@/components/site/search-traffic-chart";
import { searchTrafficFor } from "@/lib/dashboard/search-traffic";
import { latestAuditFor } from "@/lib/dashboard/sites";
import { requireSiteContext } from "@/lib/dashboard/site-context";
import { buildSiteView, readoutForRun } from "@/lib/daily/view";
import type { DailyReadout } from "@/lib/daily/readout-types";
import { getSiteEntitlement, hasPaidAccess } from "@/lib/billing/entitlement";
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
  const view = await buildSiteView(db, siteId, user.id, new Date(), user.email, hasPaidAccess(await getSiteEntitlement(db, user, siteId)));
  if (!view) notFound();
  const [audit, traffic] = await Promise.all([latestAuditFor(db, siteId), searchTrafficFor(db, siteId)]);

  // ?run=<id> (from the Daily loop's run history) shows that run's report instead of the newest one.
  const picked = typeof query.run === "string" ? await readoutForRun(db, siteId, query.run) : null;
  const latestRun = view.latestRun ?? null;
  const active = latestRun && (latestRun.status === "queued" || latestRun.status === "running") ? latestRun.status : null;
  // The newest run failed after the last report: say so above the (older) report.
  const failedLatest = latestRun?.status === "failed" && latestRun.localDate !== view.latestReadout?.localDate ? latestRun : null;

  const report = picked ? (
    <DailyReport readout={picked} siteId={siteId} isLatest={picked.localDate === view.latestReadout?.localDate} />
  ) : view.latestReadout ? (
    <DailyReport readout={view.latestReadout} siteId={siteId} isLatest />
  ) : active ? null : (
    <EmptyState icon={CalendarClock} title="No daily report yet">
      {view.dailyEnabled ? "No daily readout yet. The first one appears after the next scheduled run." : "Daily checks are not turned on for this site."}
    </EmptyState>
  );

  return (
    <div className="space-y-6">
      {view.missedRun ? <MissedRunBanner missedRun={view.missedRun} /> : null}
      {active && !picked ? <RunInProgress status={active} /> : null}
      {failedLatest && !view.missedRun && !picked ? (
        <Notice role="alert" tone="danger" title={`The daily check on ${formatDate(failedLatest.localDate)} failed.`}>
          {failedLatest.error ?? "Nothing was changed on your site."}
        </Notice>
      ) : null}
      {traffic.points.length > 0 ? <SearchTrafficChart traffic={traffic} /> : null}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_18rem] lg:items-start">
        <div className="min-w-0">{report}</div>
        <aside aria-label="Site summary" className="space-y-4 lg:sticky lg:top-6">
          <LatestAuditCard siteId={siteId} audit={audit} />
          <ScoreTrend trend={view.scoreTrend} />
          <nav aria-label="Next steps" className={`${PANEL} divide-y divide-ink-700/80 text-sm`}>
            <QuickLink href={`/sites/${siteId}/queue`} icon={Inbox}>Review fixes</QuickLink>
            <QuickLink href={`/sites/${siteId}/rankings`} icon={TrendingUp}>See rankings</QuickLink>
            <QuickLink href={`/sites/${siteId}/loop`} icon={CalendarClock}>Daily loop and run history</QuickLink>
          </nav>
        </aside>
      </div>
    </div>
  );
}

function QuickLink({ href, icon: Icon, children }: { href: string; icon: typeof Inbox; children: React.ReactNode }) {
  return (
    <Link href={href} className="group flex items-center gap-3 px-5 py-3 text-fog-300 transition-colors duration-150 first:rounded-t-2xl last:rounded-b-2xl hover:bg-ink-800/60 hover:text-fog-100">
      <Icon aria-hidden className="size-4 shrink-0 text-fog-500 group-hover:text-fog-300" />
      <span className="flex-1">{children}</span>
      <ChevronRight aria-hidden className="size-4 text-fog-600 transition-transform duration-150 group-hover:translate-x-0.5" />
    </Link>
  );
}

function DailyReport({ readout, siteId, isLatest }: { readout: DailyReadout; siteId: string; isLatest: boolean }) {
  return (
    <section id="daily-report" aria-labelledby="daily-report-heading" className="scroll-mt-6 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="daily-report-heading" className="text-lg font-semibold tracking-[-0.01em]">
          {isLatest ? "Latest daily report" : `Daily report, ${formatDate(readout.localDate)}`}
        </h2>
        {isLatest ? (
          <Link href={`/sites/${siteId}/loop`} className={TEXT_LINK + " text-sm"}>
            Run history
          </Link>
        ) : (
          <Link href={`/sites/${siteId}`} className={TEXT_LINK + " text-sm"}>
            Back to latest
          </Link>
        )}
      </div>
      <DailyReadoutView readout={readout} siteId={siteId} />
    </section>
  );
}
