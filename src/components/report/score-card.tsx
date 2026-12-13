import type { NotMeasuredEntry } from "@/lib/report/view";
import { CATEGORY_LABEL, scoreHue } from "./labels";
import { Metric } from "./metric";

const R = 52;
const C = 2 * Math.PI * R;

function ScoreRing({ score }: { score: number | null }) {
  const color = score === null ? "var(--border)" : `oklch(0.8 0.17 ${scoreHue(score)})`;
  return (
    <div className="relative size-40 shrink-0" role="img" aria-label={score === null ? "Score not measured" : `Score ${score} out of 100`}>
      <svg viewBox="0 0 120 120" className="size-full -rotate-90">
        <circle cx="60" cy="60" r={R} fill="none" stroke="var(--muted)" strokeWidth="10" />
        {score !== null ? (
          <circle
            cx="60" cy="60" r={R} fill="none" stroke={color} strokeWidth="10" strokeLinecap="round"
            strokeDasharray={`${(score / 100) * C} ${C}`}
          />
        ) : null}
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
        <Metric value={score} className={score === null ? "px-6 text-sm" : "font-heading text-5xl font-semibold leading-none"} />
        {score !== null ? <span className="mt-1 text-xs text-muted-foreground">out of 100</span> : null}
      </div>
    </div>
  );
}

export function ScoreCard({
  score,
  partial,
  notMeasured,
}: {
  score: number | null;
  partial: boolean;
  notMeasured: NotMeasuredEntry[];
}) {
  return (
    <section aria-label="Overall score" className="card-hairline glass flex flex-col gap-6 rounded-3xl p-6 sm:flex-row sm:items-center sm:p-8">
      <ScoreRing score={score} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-heading text-xl font-semibold">Overall score</h2>
          {partial ? (
            <span className="rounded-full border border-amber-400/25 bg-amber-400/10 px-2.5 py-0.5 text-xs font-medium text-amber-300">Partial</span>
          ) : null}
        </div>
        {partial ? (
          <p className="mt-1 text-sm text-muted-foreground">
            {score === null
              ? "HUI could not measure enough of this site to give a score."
              : "This score only covers the categories HUI could measure. It is not extrapolated."}
          </p>
        ) : null}
        {notMeasured.length > 0 ? (
          <ul className="mt-4 space-y-1.5 text-sm">
            {notMeasured.map((n) => (
              <li key={`${n.category}-${n.reason}`}>
                <span className="font-medium">{CATEGORY_LABEL[n.category]}</span>
                <span className="text-muted-foreground">
                  {n.partial ? " (partly assessed): " : " (not measured): "}
                  {n.reason}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </section>
  );
}
