import { Suspense } from "react";
import { ComingNext, GatedTab } from "@/components/site/gated-tab";

export default function ArticlesPage(props: PageProps<"/sites/[siteId]/articles">) {
  return (
    <Suspense fallback={<p role="status" className="text-muted-foreground">Loading.</p>}>
      <GatedTab params={props.params} slug="articles" title="Articles">
        <ComingNext>Coming next: article topics and drafts will appear here.</ComingNext>
      </GatedTab>
    </Suspense>
  );
}
