import { AutoRefresh } from "@/components/site/auto-refresh";
import { Spinner } from "@/components/site/run-now-button";

/** A daily check that is queued or running: says so, and refreshes the page until it finishes. */
export function RunInProgress({ status }: { status: "queued" | "running" }) {
  return (
    <div role="status" className="flex items-start gap-3 rounded-xl border border-sky-400/20 bg-sky-400/[0.06] px-4 py-3 text-sm">
      <span className="mt-0.5 text-sky-300">
        <Spinner />
      </span>
      <div>
        <p className="font-medium text-fog-100">{status === "queued" ? "Today's check is queued" : "Today's check is running"}</p>
        <p className="text-fog-300">This usually takes a minute or two. The report appears here when it finishes.</p>
      </div>
      <AutoRefresh />
    </div>
  );
}
