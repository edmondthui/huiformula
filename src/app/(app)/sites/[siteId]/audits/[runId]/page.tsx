import { Suspense } from "react";
import { AuditContent } from "@/components/report/audit-content";

/** The audit report inside the site workspace (sidebar and site tabs stay in place). */
async function SiteAudit({ params }: { params: Promise<{ siteId: string; runId: string }> }) {
  const { siteId, runId } = await params;
  return <AuditContent runId={runId} siteId={siteId} path={`/sites/${siteId}/audits/${runId}`} />;
}

export default function SiteAuditPage(props: PageProps<"/sites/[siteId]/audits/[runId]">) {
  return (
    <div className="mx-auto w-full max-w-3xl">
      <Suspense fallback={<p role="status" className="text-sm text-fog-400">Loading your audit.</p>}>
        <SiteAudit params={props.params} />
      </Suspense>
    </div>
  );
}
