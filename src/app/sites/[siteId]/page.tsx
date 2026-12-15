import { Suspense } from "react";
import { OverviewContent } from "@/components/site/overview-content";

export default function SitePage(props: PageProps<"/sites/[siteId]">) {
  return (
    <Suspense fallback={<p role="status" className="text-muted-foreground">Loading your site.</p>}>
      <OverviewContent params={props.params} searchParams={props.searchParams} />
    </Suspense>
  );
}
