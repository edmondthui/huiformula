import { Suspense } from "react";
import { GatedTab } from "@/components/site/gated-tab";

export default function RankingsPage(props: PageProps<"/sites/[siteId]/rankings">) {
  return (
    <Suspense fallback={<p role="status" className="text-muted-foreground">Loading.</p>}>
      <GatedTab params={props.params} slug="rankings" title="Rankings"></GatedTab>
    </Suspense>
  );
}
