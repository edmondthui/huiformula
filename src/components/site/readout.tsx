import type { Category } from "@/lib/audit/types";
import type { PageChange } from "@/lib/daily/diff";
import type { DailyReadout, GscHeadline } from "@/lib/daily/readout-types";
import type { SiteView } from "@/lib/daily/view";
import { CHANGE_TYPE_LABEL } from "@/lib/queue/types";
import { CATEGORY_LABEL, CATEGORY_ORDER, scoreHue } from "@/components/report/labels";
import { Metric } from "@/components/report/metric";

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}/;

/** Formats an ISO timestamp or a YYYY-MM-DD date as a calendar date (UTC), e.g. "Dec 13, 2026". */
export function formatDate(at: string): string {
  const day = DATE_ONLY.exec(at)?.[0];
  if (!day) return at;
  return new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", year: "numeric", month: "short", day: "numeric" });
}

const NO_SCORE_REASON: Record<DailyReadout["reachability"], string> = {
  ok: "HUI could not measure enough of this site to give a score.",
  blocked: "Your site blocked HUI's crawler today, so no checks ran.",
  unreachable: "HUI could not reach your site today, so no checks ran.",
};

function Collapsible({ title, count, children }: { title: string; count: number; children: React.ReactNode }) {
  return (
    <details className="rounded-xl border bg-card px-5 py-3">
      <summary className="cursor-pointer text-sm font-medium">
        {title} <span className="text-muted-foreground">({count})</span>
      </summary>
      <div className="mt-3 text-sm">{children}</div>
    </details>
  );
}

function show(v: unknown): string {
  if (v === null || v === undefined) return "none";
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > 120 ? `${s.slice(0, 117)}...` : s;
}

function ChangeList({ changes }: { changes: PageChange[] }) {
  return (
    <ul className="space-y-2">
      {changes.map((c, i) => (
        <li key={`${c.url}-${c.kind}-${i}`} className="min-w-0">
          <span className="font-medium">{c.kind.replaceAll("_", " ")}</span>{" "}
          <span className="break-all text-muted-foreground">{c.url}</span>
          <div className="break-words text-muted-foreground">
            {show(c.before)} &rarr; {show(c.after)}
          </div>
        </li>
      ))}
    </ul>
  );
}

function splitKey(key: string): { code: string; url: string | null } {
  const i = key.indexOf("|");
  return i === -1 ? { code: key, url: null } : { code: key.slice(0, i), url: key.slice(i + 1) || null };
}

export function ScoreSummary({ score, reachability }: { score: DailyReadout["score"]; reachability: DailyReadout["reachability"] }) {
  const value = score.score;
  const carriedBy = new Map(score.carried.map((c) => [c.category, c.from]));
  return (
    <section aria-label="Today's score" className="rounded-2xl border bg-card p-6 sm:p-8">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="font-heading text-xl font-semibold">Today&apos;s score</h2>
        {value !== null && score.partial ? (
          <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-medium text-amber-900">Partial</span>
        ) : null}
      </div>
      {value === null ? (
        <div className="mt-3">
          <p className="font-heading text-3xl font-semibold">No score today</p>
          <p className="mt-1 text-sm text-muted-foreground">{NO_SCORE_REASON[reachability]}</p>
        </div>
      ) : (
        <p className="mt-3 font-heading text-5xl font-semibold leading-none" style={{ color: `oklch(0.5 0.16 ${scoreHue(value)})` }}>
          {value}
          <span className="ml-1 text-sm font-normal text-muted-foreground">out of 100</span>
        </p>
      )}
      {value !== null && score.partial ? (
        <p className="mt-2 text-sm text-muted-foreground">This score only covers the categories HUI could measure. It is not extrapolated.</p>
      ) : null}
      <ul className="mt-5 grid gap-x-8 gap-y-1.5 text-sm sm:grid-cols-2">
        {CATEGORY_ORDER.map((c: Category) => {
          const from = carriedBy.get(c);
          return (
            <li key={c} className="flex items-baseline justify-between gap-3">
              <span>{CATEGORY_LABEL[c]}</span>
              <span className="text-right">
                <Metric value={score.categories[c] ?? null} />
                {from ? (
                  <span className="block text-xs text-muted-foreground">
                    {c === "performance" ? `carried from PageSpeed check on ${formatDate(from)}` : `carried from audit on ${formatDate(from)}`}
                  </span>
                ) : null}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Headline({ label, h }: { label: string; h: GscHeadline | null }) {
  return (
    <div>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-medium tabular-nums">
        {h === null ? (
          <span className="font-normal italic text-muted-foreground">Not measured</span>
        ) : h.previous === null ? (
          <>
            {h.current.toLocaleString("en-US")} <span className="font-normal text-muted-foreground">(No previous-period data)</span>
          </>
        ) : (
          <>
            {h.previous.toLocaleString("en-US")} &rarr; {h.current.toLocaleString("en-US")}
          </>
        )}
      </dd>
    </div>
  );
}

function SearchSection({ readout }: { readout: DailyReadout }) {
  const g = readout.gsc;
  if (!g || !g.hasData) {
    return (
      <section aria-label="Search Console results" className="rounded-xl border bg-card px-5 py-4 text-sm">
        <h3 className="font-medium">Search Console</h3>
        <p className="mt-1 text-muted-foreground">{readout.gscNotMeasured ?? "No Search Console data"}</p>
      </section>
    );
  }
  return (
    <section aria-label="Search Console results" className="space-y-3">
      <div className="rounded-xl border bg-card px-5 py-4 text-sm">
        <h3 className="font-medium">Search Console, last 28 days</h3>
        <dl className="mt-2 grid gap-3 sm:grid-cols-2">
          <Headline label="Clicks" h={g.clicks} />
          <Headline label="Impressions" h={g.impressions} />
        </dl>
      </div>
      {g.lostQueries.length > 0 ? (
        <Collapsible title="Lost queries" count={g.lostQueries.length}>
          <ul className="space-y-2">
            {g.lostQueries.map((q) => (
              <li key={`${q.query}-${q.page}`}>
                <span className="font-medium">{q.query}</span> <span className="break-all text-muted-foreground">{q.page}</span>
                <div className="text-muted-foreground">
                  clicks {q.clicksBefore} &rarr; {q.clicksNow}; position {q.positionBefore.toFixed(1)} &rarr;{" "}
                  {q.positionNow === null ? "not ranking" : q.positionNow.toFixed(1)}
                </div>
              </li>
            ))}
          </ul>
        </Collapsible>
      ) : null}
      <Collapsible title="Quick wins" count={g.quickWins.length}>
        {g.quickWins.length === 0 ? (
          <p className="text-muted-foreground">None found today.</p>
        ) : (
          <ul className="space-y-2">
            {g.quickWins.map((q) => (
              <li key={`${q.query}-${q.page}`}>
                <span className="font-medium">{q.query}</span> <span className="break-all text-muted-foreground">{q.page}</span>
                <div className="text-muted-foreground">
                  position {q.position.toFixed(1)}, {q.impressions.toLocaleString("en-US")} impressions
                </div>
              </li>
            ))}
          </ul>
        )}
      </Collapsible>
      <Collapsible title="Content gaps" count={g.contentGaps.length}>
        {g.contentGaps.length === 0 ? (
          <p className="text-muted-foreground">None found today.</p>
        ) : (
          <ul className="space-y-2">
            {g.contentGaps.map((q) => (
              <li key={q.query}>
                <span className="font-medium">{q.query}</span>
                <div className="text-muted-foreground">
                  {q.impressions.toLocaleString("en-US")} impressions, best position {q.bestPosition.toFixed(1)}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Collapsible>
      {readout.gscNotMeasured ? <p className="text-sm text-muted-foreground">{readout.gscNotMeasured}</p> : null}
    </section>
  );
}

export function DailyReadoutView({ readout }: { readout: DailyReadout }) {
  const { checks } = readout;
  return (
    <div className="space-y-5">
      <p className="text-sm text-muted-foreground">
        Readout for {formatDate(readout.localDate)} ({readout.full ? "full crawl" : "incremental crawl"})
      </p>
      {readout.baseline ? (
        <p className="rounded-xl border bg-card px-5 py-3 text-sm">
          This is the first daily run, so it is the baseline. Changes appear from tomorrow.
        </p>
      ) : null}
      <ScoreSummary score={readout.score} reachability={readout.reachability} />

      {readout.autoApplied && readout.autoApplied.length > 0 ? (
        <section aria-label="Applied automatically" className="rounded-xl border bg-card px-5 py-4 text-sm">
          <h3 className="font-medium">Applied automatically</h3>
          <ul className="mt-2 space-y-1.5">
            {readout.autoApplied.map((a) => (
              <li key={a.id} className="min-w-0">
                <span className="font-medium">{CHANGE_TYPE_LABEL[a.type] ?? a.type}</span>{" "}
                <span className="break-all text-muted-foreground">{a.url}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <Collapsible title="Regressions" count={readout.regressions.length}>
        {readout.regressions.length === 0 ? <p className="text-muted-foreground">No regressions today.</p> : <ChangeList changes={readout.regressions} />}
      </Collapsible>
      <Collapsible title="New problems" count={checks.newFindings.length}>
        {checks.newFindings.length === 0 ? (
          <p className="text-muted-foreground">No new problems today.</p>
        ) : (
          <ul className="space-y-2">
            {checks.newFindings.map((f, i) => (
              <li key={`${f.code}-${f.url ?? ""}-${i}`}>
                <span className="font-medium">{f.message}</span> <span className="text-muted-foreground">({f.severity})</span>
                {f.url ? <div className="break-all text-muted-foreground">{f.url}</div> : null}
              </li>
            ))}
          </ul>
        )}
      </Collapsible>
      <Collapsible title="Resolved" count={checks.resolvedCodes.length}>
        {checks.resolvedCodes.length === 0 ? (
          <p className="text-muted-foreground">Nothing resolved today.</p>
        ) : (
          <ul className="space-y-1.5">
            {checks.resolvedCodes.map((key) => {
              const { code, url } = splitKey(key);
              return (
                <li key={key}>
                  <span className="font-medium">{code}</span>
                  {url ? <span className="break-all text-muted-foreground"> {url}</span> : null}
                </li>
              );
            })}
          </ul>
        )}
      </Collapsible>
      <Collapsible title="All changes" count={readout.changes.length}>
        {readout.changes.length === 0 ? <p className="text-muted-foreground">No page changes today.</p> : <ChangeList changes={readout.changes} />}
      </Collapsible>

      <SearchSection readout={readout} />

      {readout.notMeasured.length > 0 ? (
        <section aria-label="Not measured" className="rounded-xl border bg-card px-5 py-4 text-sm">
          <h3 className="font-medium">Not measured</h3>
          <ul className="mt-2 space-y-1.5">
            {readout.notMeasured.map((n) => (
              <li key={`${n.what}-${n.reason}`}>
                <span className="font-medium">{n.what}</span>
                <span className="text-muted-foreground"> (not measured): {n.reason}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

export function MissedRunBanner({ missedRun }: { missedRun: NonNullable<SiteView["missedRun"]> }) {
  return (
    <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 px-5 py-4 text-sm text-amber-950">
      <p className="font-medium">
        {missedRun.lastSuccessAt
          ? `No successful daily run since ${formatDate(missedRun.lastSuccessAt)}.`
          : "No daily run has succeeded yet."}
      </p>
      {missedRun.lastFailure ? <p className="mt-1">Last failure: {missedRun.lastFailure}</p> : null}
    </div>
  );
}

/** Sparkline of daily scores. A null score breaks the line (a gap), it is never plotted as 0. */
export function ScoreTrend({ trend }: { trend: SiteView["scoreTrend"] }) {
  const W = 300;
  const H = 80;
  const pad = 6;
  const n = trend.length;
  if (n === 0) return null;
  const x = (i: number) => (n === 1 ? W / 2 : pad + (i * (W - 2 * pad)) / (n - 1));
  const y = (s: number) => H - pad - (s / 100) * (H - 2 * pad);
  const segments: { i: number; s: number }[][] = [];
  let cur: { i: number; s: number }[] = [];
  trend.forEach((p, i) => {
    if (p.score === null) {
      if (cur.length) segments.push(cur);
      cur = [];
    } else cur.push({ i, s: p.score });
  });
  if (cur.length) segments.push(cur);
  const measured = trend.filter((p) => p.score !== null).length;
  return (
    <section aria-label="Score trend" className="rounded-xl border bg-card px-5 py-4">
      <h3 className="text-sm font-medium">Score, last {n} daily runs</h3>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="mt-2 h-20 w-full"
        role="img"
        aria-label={`Daily score trend: ${measured} of ${n} days have a score`}
      >
        {segments.map((seg) => (
          <g key={seg[0].i}>
            {seg.length > 1 ? (
              <polyline fill="none" stroke="var(--primary)" strokeWidth="2" points={seg.map((p) => `${x(p.i)},${y(p.s)}`).join(" ")} />
            ) : null}
            {seg.map((p) => (
              <circle key={p.i} cx={x(p.i)} cy={y(p.s)} r="2.5" fill="var(--primary)">
                <title>{`${trend[p.i].localDate}: ${p.s}${trend[p.i].partial ? " (partial)" : ""}`}</title>
              </circle>
            ))}
          </g>
        ))}
      </svg>
      {measured < n ? <p className="mt-1 text-xs text-muted-foreground">Gaps are days with no score because the checks did not run.</p> : null}
    </section>
  );
}
