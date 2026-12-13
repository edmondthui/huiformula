import type { ActionPlanItem } from "@/lib/audit/ai-steps";
import { CATEGORY_LABEL, SEVERITY_LABEL, SEVERITY_RANK } from "./labels";

const byPriority = (a: ActionPlanItem, b: ActionPlanItem) => SEVERITY_RANK[a.priority] - SEVERITY_RANK[b.priority];

/** Top 5 low-effort items, most important first (stable for equal priority). */
export function quickWins(items: ActionPlanItem[]): ActionPlanItem[] {
  return items
    .filter((i) => i.effort === "low")
    .map((item, index) => ({ item, index }))
    .sort((a, b) => byPriority(a.item, b.item) || a.index - b.index)
    .slice(0, 5)
    .map(({ item }) => item);
}

const PRIORITY_STYLE: Record<ActionPlanItem["priority"], string> = {
  critical: "border border-rose-400/25 bg-rose-400/10 text-rose-300",
  high: "border border-orange-400/25 bg-orange-400/10 text-orange-300",
  medium: "border border-amber-400/25 bg-amber-400/10 text-amber-300",
  low: "border border-ink-600 bg-ink-800/60 text-fog-400",
};

function PriorityTag({ priority }: { priority: ActionPlanItem["priority"] }) {
  return <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${PRIORITY_STYLE[priority]}`}>{SEVERITY_LABEL[priority]}</span>;
}

export function QuickWins({ items }: { items: ActionPlanItem[] }) {
  const wins = quickWins(items);
  if (wins.length === 0) return null;
  return (
    <section aria-labelledby="quick-wins" className="card-hairline glass rounded-3xl p-6 sm:p-8">
      <h2 id="quick-wins" className="font-heading text-xl font-semibold">Quick wins</h2>
      <p className="mt-1 text-sm text-muted-foreground">Low effort, start here.</p>
      <ol aria-label="Quick wins" className="mt-5 space-y-4">
        {wins.map((item) => (
          <li key={item.title} className="flex gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{item.title}</span>
                <PriorityTag priority={item.priority} />
              </div>
              <p className="mt-1 text-sm text-muted-foreground">{item.why}</p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

export function ActionPlan({ items }: { items: ActionPlanItem[] }) {
  if (items.length === 0) {
    return (
      <section aria-labelledby="action-plan">
        <h2 id="action-plan" className="font-heading text-2xl font-semibold">Action plan</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          HUI could not build an action plan for this audit. The findings above still list what to fix.
        </p>
      </section>
    );
  }
  const sorted = items.map((item, index) => ({ item, index })).sort((a, b) => byPriority(a.item, b.item) || a.index - b.index);
  return (
    <section aria-labelledby="action-plan">
      <h2 id="action-plan" className="font-heading text-2xl font-semibold">Action plan</h2>
      <ul className="mt-5 divide-y divide-ink-700/60 overflow-hidden rounded-3xl border border-ink-700/60 bg-ink-950/60">
        {sorted.map(({ item }) => (
          <li key={item.title} className="p-5">
            <details>
              <summary className="flex cursor-pointer flex-wrap items-center gap-2 rounded-md outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
                <span className="font-medium">{item.title}</span>
                <PriorityTag priority={item.priority} />
                <span className="text-xs text-muted-foreground">
                  {CATEGORY_LABEL[item.category]}, {item.effort} effort
                </span>
              </summary>
              <dl className="mt-3 space-y-2 text-sm">
                <div>
                  <dt className="font-medium">Why it matters</dt>
                  <dd className="text-muted-foreground">{item.why}</dd>
                </div>
                <div>
                  <dt className="font-medium">How to fix it</dt>
                  <dd className="text-muted-foreground">{item.how}</dd>
                </div>
              </dl>
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}
