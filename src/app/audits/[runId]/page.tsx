import { Suspense } from "react";
import { AuditContent } from "@/components/report/audit-content";
import { PAGE_PAD } from "@/components/ui/page-spacing";

async function StandaloneAudit({ params }: { params: Promise<{ runId: string }> }) {
  const { runId } = await params;
  return <AuditContent runId={runId} path={`/audits/${runId}`} />;
}

export default function AuditPage(props: PageProps<"/audits/[runId]">) {
  return (
    <main className={`mx-auto w-full max-w-3xl flex-1 ${PAGE_PAD}`}>
      <Suspense fallback={<p role="status" className="text-muted-foreground">Loading your audit.</p>}>
        <StandaloneAudit params={props.params} />
      </Suspense>
    </main>
  );
}
