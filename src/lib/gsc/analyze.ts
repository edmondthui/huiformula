import type { PageSnapshot } from "@/lib/crawl/types";
import type { GscRow } from "@/lib/db/schema";

export interface GscInsights {
  hasData: boolean;
  clicks: { current: number; previous: number } | null;
  impressions: { current: number; previous: number } | null;
  lostQueries: {
    query: string;
    page: string;
    clicksBefore: number;
    clicksNow: number;
    positionBefore: number;
    positionNow: number;
  }[];
  quickWins: { query: string; page: string; position: number; impressions: number }[];
  contentGaps: { query: string; impressions: number; bestPosition: number }[];
}

const TOP = 20;
const sum = (rows: GscRow[], k: "clicks" | "impressions") => rows.reduce((a, r) => a + r[k], 0);
const tokens = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 3);

export function analyzeGsc(
  current: GscRow[],
  previous: GscRow[],
  pages: ReadonlyMap<string, PageSnapshot>,
): GscInsights {
  if (current.length + previous.length === 0) {
    return { hasData: false, clicks: null, impressions: null, lostQueries: [], quickWins: [], contentGaps: [] };
  }

  const now = new Map(current.map((r) => [`${r.query}\u0000${r.page}`, r]));
  const lostQueries = previous
    .filter((p) => p.clicks >= 10)
    .map((p) => {
      const c = now.get(`${p.query}\u0000${p.page}`);
      // A pair absent from the current window has 0 clicks; its position is unknown, so the old one is kept.
      return { p, clicksNow: c?.clicks ?? 0, positionNow: c?.position ?? p.position };
    })
    .filter((x) => x.clicksNow <= x.p.clicks * 0.5 || x.positionNow - x.p.position >= 3)
    .sort((a, b) => b.p.clicks - b.clicksNow - (a.p.clicks - a.clicksNow))
    .slice(0, TOP)
    .map((x) => ({
      query: x.p.query,
      page: x.p.page,
      clicksBefore: x.p.clicks,
      clicksNow: x.clicksNow,
      positionBefore: x.p.position,
      positionNow: x.positionNow,
    }));

  const quickWins = current
    .filter((r) => r.position >= 4 && r.position <= 15 && r.impressions >= 50)
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, TOP)
    .map((r) => ({ query: r.query, page: r.page, position: r.position, impressions: r.impressions }));

  const byQuery = new Map<string, { query: string; impressions: number; bestPosition: number }>();
  for (const r of current) {
    const e = byQuery.get(r.query);
    if (e) {
      e.impressions += r.impressions;
      e.bestPosition = Math.min(e.bestPosition, r.position);
    } else {
      byQuery.set(r.query, { query: r.query, impressions: r.impressions, bestPosition: r.position });
    }
  }
  const texts = [...pages.values()].flatMap((p) => [p.title ?? "", p.h1.join(" ")]).map((t) => t.toLowerCase());
  const contentGaps = [...byQuery.values()]
    .filter((q) => q.impressions >= 100 && q.bestPosition > 15)
    .filter((q) => {
      const toks = tokens(q.query);
      return !texts.some((t) => toks.every((tok) => t.includes(tok)));
    })
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, TOP);

  return {
    hasData: true,
    clicks: { current: sum(current, "clicks"), previous: sum(previous, "clicks") },
    impressions: { current: sum(current, "impressions"), previous: sum(previous, "impressions") },
    lostQueries,
    quickWins,
    contentGaps,
  };
}
