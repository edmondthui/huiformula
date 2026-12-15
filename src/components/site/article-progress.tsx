import { CheckCircle2, Circle } from "lucide-react";
import { Panel } from "@/components/app/ui";
import { AutoRefresh } from "@/components/site/auto-refresh";
import { Spinner } from "@/components/site/run-now-button";
import type { ProgressStep } from "@/lib/dashboard/article";

/**
 * The writing run as a checklist that ticks over. The page refreshes itself while it shows and
 * turns into the article when the run finishes.
 */
export function ArticleProgress({ steps, queued }: { steps: ProgressStep[]; queued: boolean }) {
  const current = steps.findIndex((s) => !s.done);
  return (
    <Panel title="Writing your article" description={queued ? "Waiting to start. This usually takes a few minutes." : "This usually takes a few minutes. You can leave this page."}>
      <ol aria-label="Writing steps" className="space-y-2.5">
        {steps.map((s, i) => (
          <li key={s.key} className="flex items-center gap-2.5 text-sm">
            {s.done ? (
              <CheckCircle2 aria-hidden className="size-4 text-emerald-300" />
            ) : i === current && !queued ? (
              <span className="text-accent-400">
                <Spinner />
              </span>
            ) : (
              <Circle aria-hidden className="size-4 text-fog-600" />
            )}
            <span className={s.done ? "text-fog-200" : i === current && !queued ? "text-fog-100" : "text-fog-500"}>{s.label}</span>
            <span className="sr-only">{s.done ? "(done)" : i === current && !queued ? "(in progress)" : "(to do)"}</span>
          </li>
        ))}
      </ol>
      <AutoRefresh seconds={4} />
    </Panel>
  );
}
