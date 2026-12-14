import Link from "next/link";
import { scoreHue } from "@/components/report/labels";
import { formatDate } from "@/components/site/readout";
import type { LatestAudit } from "@/lib/dashboard/sites";

/** Overview tab: the site's newest audit score and the link to its full report. */
export function LatestAuditCard({ audit }: { audit: LatestAudit | null }) {
  if (!audit) return null;
  return (
    <section aria-labelledby="latest-audit" className="rounded-xl border bg-card px-5 py-4">
      <h2 id="latest-audit" className="font-heading text-lg font-semibold">Audit report</h2>
      <p className="mt-1 flex flex-wrap items-baseline gap-x-2 text-sm text-muted-foreground">
        {audit.score === null ? (
          <span className="font-medium text-foreground">No score</span>
        ) : (
          <>
            <span className="font-heading text-2xl font-semibold tabular-nums" style={{ color: `hsl(${scoreHue(audit.score)} 70% 60%)` }}>
              {audit.score}
            </span>
            <span>/ 100{audit.partial ? " (partial)" : ""}</span>
          </>
        )}
        <span>Audit, {formatDate(audit.at)}</span>
      </p>
      <p className="mt-3 text-sm">
        <Link href={`/audits/${audit.runId}`} className="font-medium underline underline-offset-4">View report</Link>
      </p>
    </section>
  );
}
