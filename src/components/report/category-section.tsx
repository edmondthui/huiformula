import type { Category } from "@/lib/audit/types";
import type { FindingGroup, NotMeasuredEntry } from "@/lib/report/view";
import { CATEGORY_BLURB, CATEGORY_LABEL, SEVERITY_LABEL } from "./labels";
import { Metric } from "./metric";
import { WEIGHTS } from "@/lib/audit/score";

const DOT: Record<FindingGroup["severity"], string> = {
  critical: "bg-rose-400",
  high: "bg-orange-400",
  medium: "bg-amber-400",
  low: "bg-fog-500",
};

export function CategorySection({
  category,
  score,
  entry,
  groups,
}: {
  category: Category;
  score: number | null;
  entry?: NotMeasuredEntry;
  groups: FindingGroup[];
}) {
  const id = `cat-${category}`;
  return (
    <section aria-labelledby={id} className="card-hairline glass rounded-3xl p-6 sm:p-8">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 id={id} className="font-heading text-xl font-semibold">{CATEGORY_LABEL[category]}</h3>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {CATEGORY_BLURB[category]} Counts for {WEIGHTS[category]}% of the score.
          </p>
        </div>
        <Metric value={score} unit="/100" className={score === null ? "shrink-0 text-sm" : "shrink-0 font-heading text-2xl font-semibold"} />
      </div>

      {entry ? (
        <p className="mt-4 rounded-xl border border-ink-700/60 bg-ink-900/60 px-3 py-2 text-sm">
          {entry.partial ? `Partly assessed: ${entry.reason}` : `Not measured: ${entry.reason}`}
        </p>
      ) : null}

      {groups.length > 0 ? (
        <ul className="mt-5 divide-y">
          {groups.map((g) => (
            <li key={g.code} className="py-3">
              <div className="flex items-start gap-3">
                <span aria-hidden className={`mt-1.5 size-2 shrink-0 rounded-full ${DOT[g.severity]}`} />
                <div className="min-w-0 flex-1">
                  <p className="text-sm">
                    <span className="font-medium">{SEVERITY_LABEL[g.severity]}:</span> {g.message}
                  </p>
                  {g.urls.length > 0 ? (
                    <details className="mt-1">
                      <summary className="cursor-pointer rounded text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50">
                        Affects {g.urls.length} {g.urls.length === 1 ? "page" : "pages"}
                      </summary>
                      <ul className="mt-2 space-y-1 text-xs">
                        {g.urls.map((u) => (
                          <li key={u} className="break-all text-muted-foreground">{u}</li>
                        ))}
                      </ul>
                    </details>
                  ) : (
                    <p className="mt-1 text-xs text-muted-foreground">Affects the whole site</p>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      ) : score !== null ? (
        <p className="mt-4 text-sm text-muted-foreground">No issues found in this category.</p>
      ) : null}
    </section>
  );
}
