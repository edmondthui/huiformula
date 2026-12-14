import { and, eq } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { gscConnections, gscWindows, type GscRow } from "@/lib/db/schema";
import { GSC_ROW_LIMIT } from "@/lib/gsc/client";

export type PositionBand = "1-3" | "4-10" | "11-20" | "21+";
export const OPPORTUNITY_MIN_IMPRESSIONS = 100;

export interface RankingRow {
  query: string;
  page: string;
  clicks: number;
  impressions: number;
  ctr: number;
  /** Average position over the window. */
  position: number;
  band: PositionBand;
  previous: { position: number; clicks: number } | "not_in_top_1000" | "no_previous_window";
  opportunity: boolean;
}

export interface RankingsView {
  state: "not_connected" | "no_data_yet" | "ok";
  window: { start: string; end: string } | null;
  truncated: boolean;
  rows: RankingRow[];
}

export function bandFor(position: number): PositionBand {
  if (position <= 3) return "1-3";
  if (position <= 10) return "4-10";
  if (position <= 20) return "11-20";
  return "21+";
}

interface QueryAgg {
  query: string;
  page: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

/**
 * One aggregate per query across its page rows: clicks and impressions are summed, ctr = clicks / impressions
 * (0 impressions -> 0), position is the impression-weighted average, and page is the row with the most clicks
 * (ties: more impressions).
 */
function aggregateByQuery(rows: GscRow[]): Map<string, QueryAgg> {
  const acc = new Map<string, { clicks: number; impressions: number; weighted: number; plain: number; n: number; best: GscRow }>();
  for (const r of rows) {
    const cur = acc.get(r.query);
    if (!cur) {
      acc.set(r.query, { clicks: r.clicks, impressions: r.impressions, weighted: r.position * r.impressions, plain: r.position, n: 1, best: r });
      continue;
    }
    cur.clicks += r.clicks;
    cur.impressions += r.impressions;
    cur.weighted += r.position * r.impressions;
    cur.plain += r.position;
    cur.n += 1;
    if (r.clicks > cur.best.clicks || (r.clicks === cur.best.clicks && r.impressions > cur.best.impressions)) cur.best = r;
  }
  const out = new Map<string, QueryAgg>();
  for (const [query, a] of acc) {
    out.set(query, {
      query,
      page: a.best.page,
      clicks: a.clicks,
      impressions: a.impressions,
      ctr: a.impressions > 0 ? a.clicks / a.impressions : 0,
      // Zero total impressions leaves no weight: fall back to the plain mean.
      position: a.impressions > 0 ? a.weighted / a.impressions : a.plain / a.n,
    });
  }
  return out;
}

export async function buildRankings(db: Db, siteId: string): Promise<RankingsView> {
  const [conn] = await db
    .select({ status: gscConnections.status, property: gscConnections.property })
    .from(gscConnections)
    .where(eq(gscConnections.siteId, siteId))
    .limit(1);
  if (!(conn?.status === "active" && conn.property)) return { state: "not_connected", window: null, truncated: false, rows: [] };

  const load = async (window: "current" | "previous") =>
    (await db.select().from(gscWindows).where(and(eq(gscWindows.siteId, siteId), eq(gscWindows.window, window))).limit(1))[0];
  const [current, previous] = await Promise.all([load("current"), load("previous")]);
  if (!current || current.rows.length === 0) return { state: "no_data_yet", window: null, truncated: false, rows: [] };

  const prev = previous && previous.rows.length > 0 ? aggregateByQuery(previous.rows) : null;
  const rows: RankingRow[] = [...aggregateByQuery(current.rows).values()].map((r) => {
    const band = bandFor(r.position);
    const p = prev?.get(r.query);
    return {
      query: r.query,
      page: r.page,
      clicks: r.clicks,
      impressions: r.impressions,
      ctr: r.ctr,
      position: r.position,
      band,
      previous: !prev ? "no_previous_window" : p ? { position: p.position, clicks: p.clicks } : "not_in_top_1000",
      opportunity: (band === "4-10" || band === "11-20") && r.impressions >= OPPORTUNITY_MIN_IMPRESSIONS,
    };
  });
  rows.sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions);
  return {
    state: "ok",
    window: { start: current.startDate, end: current.endDate },
    truncated: current.rows.length >= GSC_ROW_LIMIT,
    rows,
  };
}
