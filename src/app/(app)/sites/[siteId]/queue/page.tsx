import { Suspense } from "react";
import { QueueContent } from "@/components/site/queue-content";

export default function QueuePage(props: PageProps<"/sites/[siteId]/queue">) {
  return (
    <Suspense fallback={<p role="status" className="text-muted-foreground">Loading.</p>}>
      <QueueContent params={props.params} searchParams={props.searchParams} />
    </Suspense>
  );
}
