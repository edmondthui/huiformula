import { describe, expect, it } from "vitest";
import type { GscRow } from "@/lib/db/schema";
import type { PageSnapshot } from "@/lib/crawl/types";
import { analyzeGsc } from "@/lib/gsc/analyze";

const row = (o: Partial<GscRow>): GscRow => ({ query: "q", page: "https://a.test/", clicks: 0, impressions: 0, ctr: 0, position: 1, ...o });
const page = (title: string | null, h1: string[] = []) => ({ title, h1 }) as PageSnapshot;
const noPages = new Map<string, PageSnapshot>();

describe("analyzeGsc", () => {
  it("zero rows: hasData false and nulls, not zeros", () => {
    const r = analyzeGsc([], [], noPages);
    expect(r).toEqual({ hasData: false, clicks: null, impressions: null, lostQueries: [], quickWins: [], contentGaps: [] });
  });

  it("sums clicks and impressions", () => {
    const r = analyzeGsc([row({ clicks: 4, impressions: 10 }), row({ page: "b", clicks: 1, impressions: 5 })], [row({ clicks: 9, impressions: 20 })], noPages);
    expect(r.clicks).toEqual({ current: 5, previous: 9 });
    expect(r.impressions).toEqual({ current: 15, previous: 20 });
  });

  it("lostQueries thresholds", () => {
    const prev = [
      row({ query: "drop50", clicks: 10, position: 3 }),
      row({ query: "drop49", clicks: 10, position: 3 }),
      row({ query: "few", clicks: 9, position: 3 }),
      row({ query: "pos3", clicks: 10, position: 3 }),
      row({ query: "pos29", clicks: 10, position: 3 }),
      row({ query: "gone", clicks: 40, position: 2 }),
    ];
    const cur = [
      row({ query: "drop50", clicks: 5, position: 3 }),
      row({ query: "drop49", clicks: 6, position: 3 }),
      row({ query: "few", clicks: 0, position: 3 }),
      row({ query: "pos3", clicks: 10, position: 6 }),
      row({ query: "pos29", clicks: 10, position: 5.9 }),
    ];
    const r = analyzeGsc(cur, prev, noPages);
    expect(r.lostQueries.map((l) => l.query)).toEqual(["gone", "drop50", "pos3"]);
    expect(r.lostQueries[0]).toMatchObject({ clicksBefore: 40, clicksNow: 0, positionBefore: 2 });
  });

  it("lost query absent from a complete current list: 0 clicks, null position", () => {
    const prev = [row({ query: "gone", clicks: 20, position: 2 })];
    const r = analyzeGsc([row({ query: "other", clicks: 1 })], prev, noPages);
    expect(r.lostQueries).toEqual([
      { query: "gone", page: "https://a.test/", clicksBefore: 20, clicksNow: 0, positionBefore: 2, positionNow: null },
    ]);
  });

  it("lost query absent from a truncated (1000-row) current list is skipped as unknown", () => {
    const cur = Array.from({ length: 1000 }, (_, i) => row({ query: `q${i}`, clicks: 1 }));
    const r = analyzeGsc(cur, [row({ query: "gone", clicks: 20, position: 2 })], noPages);
    expect(r.lostQueries).toEqual([]);
  });

  it("quickWins position and impression boundaries", () => {
    const cur = [
      row({ query: "p4", position: 4, impressions: 50 }),
      row({ query: "p15", position: 15, impressions: 60 }),
      row({ query: "p3.9", position: 3.9, impressions: 500 }),
      row({ query: "p15.1", position: 15.1, impressions: 500 }),
      row({ query: "imp49", position: 8, impressions: 49 }),
    ];
    const r = analyzeGsc(cur, [], noPages);
    expect(r.quickWins.map((w) => w.query)).toEqual(["p15", "p4"]);
  });

  it("contentGaps: impressions, best position, token coverage", () => {
    const cur = [
      row({ query: "blue widget guide", page: "a", impressions: 60, position: 20 }),
      row({ query: "blue widget guide", page: "b", impressions: 40, position: 16 }),
      row({ query: "red gadget", impressions: 100, position: 15 }),
      row({ query: "green gizmo", impressions: 99, position: 30 }),
      row({ query: "Purple Thing", impressions: 300, position: 40 }),
      row({ query: "cheap an", impressions: 200, position: 25 }),
    ];
    const pages = new Map([
      ["x", page("Our Cheap Store")],
      ["y", page(null, ["Widget guide"])],
    ]);
    const r = analyzeGsc(cur, [], pages);
    expect(r.contentGaps).toEqual([
      { query: "Purple Thing", impressions: 300, bestPosition: 40 },
      { query: "blue widget guide", impressions: 100, bestPosition: 16 },
    ]);
  });
});
