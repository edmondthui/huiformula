import { Suspense } from "react";
import { GatedTab } from "@/components/site/gated-tab";

export default function LoopPage(props: PageProps<"/sites/[siteId]/loop">) {
  return (
    <Suspense fallback={<p role="status" className="text-muted-foreground">Loading.</p>}>
      <GatedTab params={props.params} slug="loop" title="Daily loop"></GatedTab>
    </Suspense>
  );
}
