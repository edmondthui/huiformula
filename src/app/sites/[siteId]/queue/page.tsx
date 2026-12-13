import { Suspense } from "react";
import { ComingNext, GatedTab } from "@/components/site/gated-tab";

export default function QueuePage(props: PageProps<"/sites/[siteId]/queue">) {
  return (
    <Suspense fallback={<p role="status" className="text-muted-foreground">Loading.</p>}>
      <GatedTab params={props.params} slug="queue" title="Review queue">
        <ComingNext>Coming next: HUI will propose fixes here for you to approve.</ComingNext>
      </GatedTab>
    </Suspense>
  );
}
