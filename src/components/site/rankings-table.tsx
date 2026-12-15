"use client";

import { ArrowDown, ArrowUp, Search } from "lucide-react";
import { useState } from "react";
import { Badge, INPUT } from "@/components/app/ui";
import type { RankingRow } from "@/lib/dashboard/rankings";

type Filter = "all" | RankingRow["band"] | "opportunities";
const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "1-3", label: "1–3" },
  { id: "4-10", label: "4–10" },
  { id: "11-20", label: "11–20" },
  { id: "21+", label: "21+" },
  { id: "opportunities", label: "Opportunities" },
];

function Change({ row }: { row: RankingRow }) {
  const prev = row.previous;
  if (prev === "no_previous_window") return <span className="text-xs text-fog-500">Not measured (no earlier period yet)</span>;
  if (prev === "not_in_top_1000") return <span className="text-xs text-fog-500">Not in top 1,000 last period</span>;
  const delta = prev.position - row.position; // positive = moved up the results
  if (Math.abs(delta) < 0.05) return <span className="text-fog-500">No change</span>;
  return delta > 0 ? (
    <span className="inline-flex items-center gap-1 font-medium tabular-nums text-emerald-300">
      <ArrowUp aria-hidden className="size-3.5" />Up {delta.toFixed(1)}
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 font-medium tabular-nums text-rose-300">
      <ArrowDown aria-hidden className="size-3.5" />Down {(-delta).toFixed(1)}
    </span>
  );
}

function pagePath(page: string): string {
  try {
    const u = new URL(page);
    return u.pathname + u.search;
  } catch {
    return page;
  }
}

export function RankingsTable({ rows, truncated = false }: { rows: RankingRow[]; truncated?: boolean }) {
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const needle = search.trim().toLowerCase();
  const shown = rows.filter(
    (r) =>
      (filter === "all" || (filter === "opportunities" ? r.opportunity : r.band === filter)) &&
      (needle === "" || r.query.toLowerCase().includes(needle) || r.page.toLowerCase().includes(needle)),
  );
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-1 rounded-full border border-ink-700 bg-ink-900 p-1" role="group" aria-label="Filter by average position">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              aria-pressed={filter === f.id}
              onClick={() => setFilter(f.id)}
              className="h-7 rounded-full px-3 text-[13px] font-medium text-fog-400 transition-colors duration-150 hover:text-fog-100 aria-pressed:bg-ink-700 aria-pressed:text-fog-100"
            >
              {f.label}
            </button>
          ))}
        </div>
        <div className="relative w-full sm:w-64">
        <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-fog-500" />
        <input
          type="search"
          aria-label="Search queries"
          placeholder="Search queries or pages"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className={`${INPUT} w-full pl-9`}
        />
        </div>
      </div>
      {truncated ? <p className="text-sm text-fog-400">Showing Google&apos;s top 1,000 rows for this period.</p> : null}
      <div className="max-h-[70vh] overflow-auto rounded-2xl border border-ink-700 bg-ink-900">
        <table className="w-full text-left text-sm">
          <thead className="sticky top-0 z-10 bg-ink-900 text-xs text-fog-400 shadow-[inset_0_-1px_0_var(--color-ink-700)]">
            <tr>
              <th scope="col" className="px-5 py-2.5 font-medium">Query</th>
              <th scope="col" className="px-3 py-2.5 font-medium">Page</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Clicks</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Impressions</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Avg. position</th>
              <th scope="col" className="px-5 py-2.5 font-medium">Change</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-ink-700/60">
            {shown.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-5 py-8 text-center text-fog-400">No queries match.</td>
              </tr>
            ) : (
              shown.map((r) => (
                <tr key={r.query} className="transition-colors duration-150 hover:bg-ink-800/40">
                  <td className="px-5 py-2.5 text-fog-100">
                    {r.query}
                    {r.opportunity ? <Badge tone="accent" className="ml-2">Opportunity</Badge> : null}
                  </td>
                  <td className="max-w-56 truncate px-3 py-2.5 font-mono text-xs text-fog-400" title={r.page}>{pagePath(r.page)}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums text-fog-200">{r.clicks.toLocaleString("en-US")}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums text-fog-200">{r.impressions.toLocaleString("en-US")}</td>
                  <td className="px-3 py-2.5 text-right font-medium tabular-nums text-fog-100">{r.position.toFixed(1)}</td>
                  <td className="whitespace-nowrap px-5 py-2.5"><Change row={r} /></td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
