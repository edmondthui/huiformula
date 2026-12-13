import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { gscDailyTotals, gscWindows, sites } from "@/lib/db/schema";
import { saveGscData, type GscData } from "@/lib/gsc/client";
import { createTestDb } from "../../helpers/db";

const windows = {
  current: { start: "2026-11-13", end: "2026-12-10" },
  previous: { start: "2026-10-16", end: "2026-11-12" },
};
const gscRow = (query: string, clicks: number) => ({ query, page: "https://a.test/", clicks, impressions: 10, ctr: 0.1, position: 5 });

describe("saveGscData", () => {
  let db: Db;
  let siteId: string;
  beforeEach(async () => {
    db = await createTestDb();
    const [site] = await db.insert(sites).values({ accountId: "a", url: "https://a.test", domain: "a.test" }).returning();
    siteId = site.id;
  });

  it("upserts totals without duplicating and replaces both windows with the queried dates", async () => {
    const first: GscData = {
      totals: [{ date: "2026-12-01", clicks: 1, impressions: 10, ctr: 0.1, position: 5 }],
      current: [gscRow("a", 1), gscRow("b", 2)],
      previous: [gscRow("c", 3)],
      windows,
      calls: 3,
    };
    await saveGscData(db, siteId, first, new Date("2026-12-13T00:00:00Z"));
    const second: GscData = {
      ...first,
      totals: [
        { date: "2026-12-01", clicks: 9, impressions: 10, ctr: 0.1, position: 5 },
        { date: "2026-12-02", clicks: 4, impressions: 10, ctr: 0.1, position: 5 },
      ],
      current: [gscRow("z", 7)],
      windows: { current: { start: "2026-11-14", end: "2026-12-11" }, previous: windows.previous },
    };
    await saveGscData(db, siteId, second, new Date("2026-12-14T00:00:00Z"));

    const totals = await db.select().from(gscDailyTotals).where(eq(gscDailyTotals.siteId, siteId));
    expect(totals.map((t) => [t.date, t.clicks]).sort()).toEqual([["2026-12-01", 9], ["2026-12-02", 4]]);
    const w = await db.select().from(gscWindows).where(eq(gscWindows.siteId, siteId));
    expect(w).toHaveLength(2);
    const cur = w.find((x) => x.window === "current")!;
    const prev = w.find((x) => x.window === "previous")!;
    expect([cur.startDate, cur.endDate]).toEqual(["2026-11-14", "2026-12-11"]);
    expect(cur.rows.map((r) => r.query)).toEqual(["z"]);
    expect([prev.startDate, prev.endDate]).toEqual(["2026-10-16", "2026-11-12"]);
    expect(prev.rows.map((r) => r.query)).toEqual(["c"]);
  });
});
