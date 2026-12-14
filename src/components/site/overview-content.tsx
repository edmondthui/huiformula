import { LatestAuditCard } from "@/components/site/latest-audit";
import { DailyReadoutView, MissedRunBanner, ScoreTrend } from "@/components/site/readout";
import { latestAuditFor } from "@/lib/dashboard/sites";
import { requireSiteContext } from "@/lib/dashboard/site-context";
import { buildSiteView } from "@/lib/daily/view";
import { getAccountEntitlement, hasPaidAccess } from "@/lib/billing/entitlement";
import { db } from "@/lib/db/client";
import { notFound } from "next/navigation";

export async function OverviewContent({ params }: { params: Promise<{ siteId: string }> }) {
  const { siteId } = await params;
  const { user } = await requireSiteContext(siteId, `/sites/${siteId}`);
  const view = await buildSiteView(db, siteId, user.id, new Date(), user.email, hasPaidAccess(await getAccountEntitlement(db, user)));
  if (!view) notFound();
  const audit = await latestAuditFor(db, siteId);
  return (
    <div className="space-y-6">
      {view.missedRun ? <MissedRunBanner missedRun={view.missedRun} /> : null}
      <LatestAuditCard audit={audit} />
      {view.latestReadout ? (
        <DailyReadoutView readout={view.latestReadout} />
      ) : (
        <p className="rounded-xl border bg-card px-5 py-4 text-sm text-muted-foreground">
          {view.dailyEnabled ? "No daily readout yet. The first one appears after the next scheduled run." : "Daily checks are not turned on for this site."}
        </p>
      )}
      <ScoreTrend trend={view.scoreTrend} />
    </div>
  );
}
