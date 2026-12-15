import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { PANEL, ScoreRing } from "@/components/app/ui";
import { formatDate } from "@/components/site/readout";
import type { LatestAudit } from "@/lib/dashboard/sites";

/** Overview tab: the site's newest audit score and the link to its full report. */
export function LatestAuditCard({ siteId, audit }: { siteId: string; audit: LatestAudit | null }) {
  if (!audit) return null;
  return (
    <section aria-labelledby="latest-audit" className={`${PANEL} px-5 py-4`}>
      <div className="flex items-center justify-between gap-3">
        <h2 id="latest-audit" className="text-sm font-semibold text-fog-100">Audit report</h2>
        <span className="text-xs text-fog-500">{formatDate(audit.at)}</span>
      </div>
      <div className="mt-4 flex items-center gap-4">
        <ScoreRing value={audit.score} size={64} />
        <div className="min-w-0 text-sm">
          {audit.score === null ? (
            <p className="font-medium text-fog-100">No score</p>
          ) : (
            <p className="text-fog-300">{`/ 100${audit.partial ? " (partial)" : ""}`}</p>
          )}
          <p className="text-fog-500">Full audit</p>
        </div>
      </div>
      <Link
        href={`/sites/${siteId}/audits/${audit.runId}`}
        className="mt-4 inline-flex items-center gap-1 text-sm font-medium text-accent-400 transition-colors duration-150 hover:text-accent-300"
      >
        View report
        <ChevronRight aria-hidden className="size-4" />
      </Link>
    </section>
  );
}
