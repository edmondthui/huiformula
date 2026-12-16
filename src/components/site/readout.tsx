import type { Category } from "@/lib/audit/types";
import type { PageChange } from "@/lib/daily/diff";
import type { DailyReadout, GscHeadline } from "@/lib/daily/readout-types";
import type { SiteView } from "@/lib/daily/view";
import { AUTOPILOT_SKIP_COPY } from "@/lib/articles/types";
import { STOREFRONT_LOCKED_MESSAGE } from "@/lib/crawl/storefront-password";
import { CHANGE_TYPE_LABEL } from "@/lib/queue/types";
import { CATEGORY_LABEL, CATEGORY_ORDER } from "@/components/report/labels";
import { Metric } from "@/components/report/metric";
import { cn } from "cn";
import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { Badge, Meter, Notice, PANEL, ScoreRing, type Tone } from "@/components/app/ui";

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}/;

/** Formats an ISO timestamp or a YYYY-MM-DD date as a calendar date (UTC), e.g. "Dec 13, 2026". */
export function formatDate(at: string): string {
  const day = DATE_ONLY.exec(at)?.[0];
  if (!day) return at;
  return new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", year: "numeric", month: "short", day: "numeric" });
}

/** A password-protected Shopify storefront: a block, but the merchant's fix is in Settings. */
export const LOCKED_NO_SCORE_REASON = "Your storefront is password-protected, so no checks ran. Add the storefront password in Settings so HUI can read your pages.";

const NO_SCORE_REASON: Record<DailyReadout["reachability"], string> = {
  ok: "HUI could not measure enough of this site to give a score.",
  blocked: "Your site blocked HUI's crawler today, so no checks ran.",
  unreachable: "HUI could not reach your site today, so no checks ran.",
};

/** One expandable row of the readout. `tone` colors the count when there is something to look at. */
function Collapsible({ title, count, tone = "neutral", children }: { title: string; count: number; tone?: Tone; children: React.ReactNode }) {
  return (
    <details className="group">
      <summary className="flex cursor-pointer list-none items-center gap-3 px-5 py-3.5 text-sm font-medium text-fog-100 transition-colors duration-150 hover:bg-ink-800/60 [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden className="size-4 shrink-0 text-fog-500 transition-transform duration-250 group-open:rotate-90" />
        <span className="flex-1">{title}</span>
        <Badge tone={count > 0 ? tone : "neutral"} className="tabular-nums">
          <span className="sr-only">(</span>
          {count}
          <span className="sr-only">)</span>
        </Badge>
      </summary>
      <div className="px-5 pb-4 pl-12 text-sm text-fog-200">{children}</div>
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
          <span className="break-all font-mono text-xs text-fog-400">{c.url}</span>
          <div className="break-words text-fog-400">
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

export function ScoreSummary({
  score,
  reachability,
  locked = false,
}: {
  score: DailyReadout["score"];
  reachability: DailyReadout["reachability"];
  /** Blocked by a storefront password (the readout recorded STOREFRONT_LOCKED_MESSAGE). */
  locked?: boolean;
}) {
  const value = score.score;
  const carriedBy = new Map(score.carried.map((c) => [c.category, c.from]));
  return (
    <section aria-label="Today's score" className={cn(PANEL, "p-5 sm:p-6")}>
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-[15px] font-semibold tracking-[-0.01em]">Today&apos;s score</h2>
        {value !== null && score.partial ? <Badge tone="warning">Partial</Badge> : null}
      </div>
      <div className="mt-5 grid gap-6 sm:grid-cols-[auto_1fr] sm:items-center sm:gap-8">
        {value === null ? (
          <div className="flex items-center gap-4 sm:flex-col sm:items-start">
            <ScoreRing value={null} size={112} />
            <div className="max-w-56">
              <p className="text-xl font-semibold text-fog-100">No score today</p>
              <p className="mt-1 text-sm text-fog-400">{locked && reachability === "blocked" ? LOCKED_NO_SCORE_REASON : NO_SCORE_REASON[reachability]}</p>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-4 sm:flex-col sm:items-start">
            <ScoreRing value={value} size={112} label={`Today's score: ${value} out of 100`} />
            {score.partial ? (
              <p className="max-w-56 text-xs leading-relaxed text-fog-400">This score only covers the categories HUI could measure. It is not extrapolated.</p>
            ) : (
              <p className="text-xs text-fog-500">out of 100</p>
            )}
          </div>
        )}
        <ul className="grid gap-x-8 gap-y-3.5 text-sm sm:grid-cols-2">
          {CATEGORY_ORDER.map((c: Category) => {
            const from = carriedBy.get(c);
            const v = score.categories[c] ?? null;
            return (
              <li key={c} className="min-w-0 space-y-1.5">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="text-fog-300">{CATEGORY_LABEL[c]}</span>
                  <Metric value={v} className="font-medium text-fog-100" />
                </div>
                <Meter value={v} />
                {from ? (
                  <span className="block text-xs text-fog-500">
                    {c === "performance" ? `carried from PageSpeed check on ${formatDate(from)}` : `carried from audit on ${formatDate(from)}`}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}

function Headline({ label, h }: { label: string; h: GscHeadline | null }) {
  return (
    <div className="rounded-xl border border-ink-700 bg-ink-950/60 px-4 py-3">
      <dt className="text-[13px] text-fog-400">{label}</dt>
      <dd className="mt-1 text-lg font-semibold tabular-nums tracking-[-0.01em] text-fog-100">
        {h === null ? (
          <span className="text-sm font-normal italic text-fog-400">Not measured</span>
        ) : h.previous === null ? (
          <>
            {h.current.toLocaleString("en-US")} <span className="text-sm font-normal text-fog-400">(No previous-period data)</span>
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
      <section aria-label="Search Console results" className={cn(PANEL, "px-5 py-4 text-sm")}>
        <h3 className="font-semibold text-fog-100">Search Console</h3>
        <p className="mt-1 text-fog-400">{readout.gscNotMeasured ?? "No Search Console data"}</p>
      </section>
    );
  }
  return (
    <section aria-label="Search Console results" className={cn(PANEL, "overflow-hidden")}>
      <div className="px-5 py-4 text-sm">
        <h3 className="font-semibold text-fog-100">Search Console, last 28 days</h3>
        <dl className="mt-3 grid gap-3 sm:grid-cols-2">
          <Headline label="Clicks" h={g.clicks} />
          <Headline label="Impressions" h={g.impressions} />
        </dl>
      </div>
      <div className="divide-y divide-ink-700/80 border-t border-ink-700/80">
      {g.lostQueries.length > 0 ? (
        <Collapsible title="Lost queries" count={g.lostQueries.length} tone="danger">
          <ul className="space-y-2">
            {g.lostQueries.map((q) => (
              <li key={`${q.query}-${q.page}`}>
                <span className="font-medium">{q.query}</span> <span className="break-all text-fog-400">{q.page}</span>
                <div className="text-fog-400">
                  clicks {q.clicksBefore} &rarr; {q.clicksNow}; position {q.positionBefore.toFixed(1)} &rarr;{" "}
                  {q.positionNow === null ? "not ranking" : q.positionNow.toFixed(1)}
                </div>
              </li>
            ))}
          </ul>
        </Collapsible>
      ) : null}
      <Collapsible title="Quick wins" count={g.quickWins.length} tone="accent">
        {g.quickWins.length === 0 ? (
          <p className="text-fog-400">None found today.</p>
        ) : (
          <ul className="space-y-2">
            {g.quickWins.map((q) => (
              <li key={`${q.query}-${q.page}`}>
                <span className="font-medium">{q.query}</span> <span className="break-all text-fog-400">{q.page}</span>
                <div className="text-fog-400">
                  position {q.position.toFixed(1)}, {q.impressions.toLocaleString("en-US")} impressions
                </div>
              </li>
            ))}
          </ul>
        )}
      </Collapsible>
      <Collapsible title="Content gaps" count={g.contentGaps.length} tone="info">
        {g.contentGaps.length === 0 ? (
          <p className="text-fog-400">None found today.</p>
        ) : (
          <ul className="space-y-2">
            {g.contentGaps.map((q) => (
              <li key={q.query}>
                <span className="font-medium">{q.query}</span>
                <div className="text-fog-400">
                  {q.impressions.toLocaleString("en-US")} impressions, best position {q.bestPosition.toFixed(1)}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Collapsible>
      </div>
      {readout.gscNotMeasured ? <p className="border-t border-ink-700/80 px-5 py-3 text-sm text-fog-400">{readout.gscNotMeasured}</p> : null}
    </section>
  );
}

function ArticleTitle({ siteId, id, title }: { siteId?: string; id: string; title: string }) {
  if (!siteId) return <span className="font-medium">{title}</span>;
  return (
    <Link href={`/sites/${siteId}/articles/${id}`} className="font-medium text-accent-400 hover:text-accent-300">
      {title}
    </Link>
  );
}

export function DailyReadoutView({ readout, siteId }: { readout: DailyReadout; siteId?: string }) {
  const { checks } = readout;
  return (
    <div className="space-y-4">
      <p className="text-sm text-fog-400">
        Readout for {formatDate(readout.localDate)} ({readout.full ? "full crawl" : "incremental crawl"})
      </p>
      {readout.baseline ? (
        <Notice tone="info">This is the first daily run, so it is the baseline. Changes appear from tomorrow.</Notice>
      ) : null}
      <ScoreSummary score={readout.score} reachability={readout.reachability} locked={readout.notMeasured.some((n) => n.reason === STOREFRONT_LOCKED_MESSAGE)} />

      {readout.autoApplied && readout.autoApplied.length > 0 ? (
        <section aria-label="Applied automatically" className={cn(PANEL, "border-emerald-400/20 px-5 py-4 text-sm")}>
          <h3 className="font-semibold text-fog-100">Applied automatically</h3>
          <ul className="mt-2 space-y-1.5">
            {readout.autoApplied.map((a) => (
              <li key={a.id} className="min-w-0">
                <span className="font-medium">{CHANGE_TYPE_LABEL[a.type] ?? a.type}</span>{" "}
                <span className="break-all font-mono text-xs text-fog-400">{a.url}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {readout.articlesReady && readout.articlesReady.length > 0 ? (
        <section aria-label="Articles ready" className={cn(PANEL, "px-5 py-4 text-sm")}>
          <ul className="space-y-1.5">
            {readout.articlesReady.map((a) => (
              <li key={a.id} className="min-w-0">
                New article ready: <ArticleTitle siteId={siteId} id={a.id} title={a.title} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {readout.articleAutopilot ? (
        <section aria-label="Article drafting" className={cn(PANEL, "px-5 py-4 text-sm")}>
          {readout.articleAutopilot.outcome === "enqueued" ? (
            <p>
              Drafting: <ArticleTitle siteId={siteId} id={readout.articleAutopilot.articleId} title={readout.articleAutopilot.title} />
            </p>
          ) : (
            <p className="text-fog-300">No article drafted today: {AUTOPILOT_SKIP_COPY[readout.articleAutopilot.reason]}</p>
          )}
        </section>
      ) : null}

      <div className={cn(PANEL, "divide-y divide-ink-700/80 overflow-hidden")}>
      <h3 className="px-5 py-3.5 text-sm font-semibold text-fog-100">Since the last check</h3>
      <Collapsible title="Regressions" count={readout.regressions.length} tone="danger">
        {readout.regressions.length === 0 ? <p className="text-fog-400">No regressions today.</p> : <ChangeList changes={readout.regressions} />}
      </Collapsible>
      <Collapsible title="New problems" count={checks.newFindings.length} tone="warning">
        {checks.newFindings.length === 0 ? (
          <p className="text-fog-400">No new problems today.</p>
        ) : (
          <ul className="space-y-2">
            {checks.newFindings.map((f, i) => (
              <li key={`${f.code}-${f.url ?? ""}-${i}`}>
                <span className="font-medium">{f.message}</span> <span className="text-fog-400">({f.severity})</span>
                {f.url ? <div className="break-all text-fog-400">{f.url}</div> : null}
              </li>
            ))}
          </ul>
        )}
      </Collapsible>
      <Collapsible title="Resolved" count={checks.resolvedCodes.length} tone="success">
        {checks.resolvedCodes.length === 0 ? (
          <p className="text-fog-400">Nothing resolved today.</p>
        ) : (
          <ul className="space-y-1.5">
            {checks.resolvedCodes.map((key) => {
              const { code, url } = splitKey(key);
              return (
                <li key={key}>
                  <span className="font-medium">{code}</span>
                  {url ? <span className="break-all text-fog-400"> {url}</span> : null}
                </li>
              );
            })}
          </ul>
        )}
      </Collapsible>
      <Collapsible title="All changes" count={readout.changes.length}>
        {readout.changes.length === 0 ? <p className="text-fog-400">No page changes today.</p> : <ChangeList changes={readout.changes} />}
      </Collapsible>
      </div>

      <SearchSection readout={readout} />

      {readout.notMeasured.length > 0 ? (
        <section aria-label="Not measured" className={cn(PANEL, "px-5 py-4 text-sm")}>
          <h3 className="font-semibold text-fog-100">Not measured</h3>
          <ul className="mt-2 space-y-1.5">
            {readout.notMeasured.map((n) => (
              <li key={`${n.what}-${n.reason}`}>
                <span className="font-medium">{n.what}</span>
                <span className="text-fog-400"> (not measured): {n.reason}</span>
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
    <Notice
      role="alert"
      tone="warning"
      title={missedRun.lastSuccessAt ? `No successful daily run since ${formatDate(missedRun.lastSuccessAt)}.` : "No daily run has succeeded yet."}
    >
      {missedRun.lastFailure ? <p>Last failure: {missedRun.lastFailure}</p> : null}
    </Notice>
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
  // Scale to the scores' own range (at least 10 points tall), so a climb from 80 to 86 is visible.
  const scored = trend.map((p) => p.score).filter((v): v is number => v !== null);
  const lo = scored.length ? Math.max(0, Math.min(...scored) - 5) : 0;
  const hi = scored.length ? Math.min(100, Math.max(Math.max(...scored) + 5, lo + 10)) : 100;
  const y = (s: number) => H - pad - ((s - lo) / (hi - lo)) * (H - 2 * pad);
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
    <section aria-label="Score trend" className={cn(PANEL, "px-5 py-4")}>
      <h3 className="text-sm font-semibold text-fog-100">Score, last {n} daily runs</h3>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="mt-3 h-20 w-full overflow-visible"
        role="img"
        aria-label={`Daily score trend: ${measured} of ${n} days have a score`}
      >
        <line x1={0} x2={W} y1={H - 1} y2={H - 1} stroke="var(--color-ink-700)" strokeWidth="1" />
        {segments.map((seg) => (
          <g key={seg[0].i}>
            {seg.length > 1 ? (
              <polyline fill="none" stroke="var(--color-accent-500)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" points={seg.map((p) => `${x(p.i)},${y(p.s)}`).join(" ")} />
            ) : null}
            {seg.map((p) => (
              <circle key={p.i} cx={x(p.i)} cy={y(p.s)} r="3" fill="var(--color-ink-900)" stroke="var(--color-accent-500)" strokeWidth="2">
                <title>{`${trend[p.i].localDate}: ${p.s}${trend[p.i].partial ? " (partial)" : ""}`}</title>
              </circle>
            ))}
          </g>
        ))}
      </svg>
      {scored.length > 0 ? (
        <p className="mt-2 flex justify-between text-xs tabular-nums text-fog-500">
          <span>Low {Math.min(...scored)}</span>
          <span>High {Math.max(...scored)}</span>
        </p>
      ) : null}
      {measured < n ? <p className="mt-1 text-xs text-fog-500">Gaps are days with no score because the checks did not run.</p> : null}
    </section>
  );
}
