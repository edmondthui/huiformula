import { Suspense } from "react";
import { LoopContent } from "@/components/site/loop-content";

export default function LoopPage(props: PageProps<"/sites/[siteId]/loop">) {
  return (
    <Suspense fallback={<p role="status" className="text-muted-foreground">Loading.</p>}>
      <LoopContent params={props.params} searchParams={props.searchParams} />
    </Suspense>
  );
}
