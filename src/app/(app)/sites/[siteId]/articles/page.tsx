import { Suspense } from "react";
import { GatedTab } from "@/components/site/gated-tab";
import { TopicsContent } from "@/components/site/topics-content";

export default function ArticlesPage(props: PageProps<"/sites/[siteId]/articles">) {
  return (
    <Suspense fallback={<p role="status" className="text-muted-foreground">Loading.</p>}>
      <GatedTab params={props.params} slug="articles" title="Articles">
        <TopicsContent params={props.params} searchParams={props.searchParams} />
      </GatedTab>
    </Suspense>
  );
}
