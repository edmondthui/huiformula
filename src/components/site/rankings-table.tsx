"use client";

import { useState } from "react";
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
  if (prev === "no_previous_window") return <span className="text-muted-foreground">Not measured (no earlier period yet)</span>;
  if (prev === "not_in_top_1000") return <span className="text-muted-foreground">Not in top 1,000 last period</span>;
  const delta = prev.position - row.position; // positive = moved up the results
  if (Math.abs(delta) < 0.05) return <span className="text-muted-foreground">No change</span>;
  return delta > 0 ? (
    <span className="text-emerald-700 dark:text-emerald-400">
      <span aria-hidden="true">▲ </span>Up {delta.toFixed(1)}
    </span>
  ) : (
    <span className="text-destructive">
      <span aria-hidden="true">▼ </span>Down {(-delta).toFixed(1)}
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
        <div className="flex flex-wrap gap-2" role="group" aria-label="Filter by average position">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              aria-pressed={filter === f.id}
              onClick={() => setFilter(f.id)}
              className="rounded-full border px-3 py-1 text-sm aria-pressed:bg-primary aria-pressed:text-primary-foreground"
            >
              {f.label}
            </button>
          ))}
        </div>
        <input
          type="search"
          aria-label="Search queries"
          placeholder="Search queries or pages"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-64 rounded-md border bg-background px-3 py-1.5 text-sm"
        />
      </div>
      {truncated ? <p className="text-sm text-muted-foreground">Showing Google&apos;s top 1,000 rows for this period.</p> : null}
      <div className="overflow-x-auto rounded-xl border bg-card">
        <table className="w-full text-left text-sm">
          <thead className="text-muted-foreground">
            <tr>
              <th scope="col" className="px-5 py-2 font-medium">Query</th>
              <th scope="col" className="px-3 py-2 font-medium">Page</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Clicks</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Impressions</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Avg. position</th>
              <th scope="col" className="px-5 py-2 font-medium">Change</th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-5 py-3 text-muted-foreground">No queries match.</td>
              </tr>
            ) : (
              shown.map((r) => (
                <tr key={r.query} className="border-t">
                  <td className="px-5 py-2">
                    {r.query}
                    {r.opportunity ? <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">Opportunity</span> : null}
                  </td>
                  <td className="max-w-56 truncate px-3 py-2 text-muted-foreground" title={r.page}>{pagePath(r.page)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.clicks}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.impressions}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.position.toFixed(1)}</td>
                  <td className="px-5 py-2"><Change row={r} /></td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
