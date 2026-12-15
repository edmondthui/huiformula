import { Suspense } from "react";
import { RankingsContent } from "@/components/site/rankings-content";

export default function RankingsPage(props: PageProps<"/sites/[siteId]/rankings">) {
  return (
    <Suspense fallback={<p role="status" className="text-muted-foreground">Loading.</p>}>
      <RankingsContent params={props.params} />
    </Suspense>
  );
}
