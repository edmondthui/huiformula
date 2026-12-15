import { AutoRefresh } from "@/components/site/auto-refresh";
import { Spinner } from "@/components/site/run-now-button";

/** A daily check that is queued or running: says so, and refreshes the page until it finishes. */
export function RunInProgress({ status }: { status: "queued" | "running" }) {
  return (
    <div role="status" className="flex items-center gap-3 rounded-xl border border-primary/30 bg-primary/5 px-5 py-4 text-sm">
      <Spinner />
      <div>
        <p className="font-medium">{status === "queued" ? "Today's check is queued" : "Today's check is running"}</p>
        <p className="text-muted-foreground">This usually takes a minute or two. The report appears here when it finishes.</p>
      </div>
      <AutoRefresh />
    </div>
  );
}
