import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { gscDailyTotals, runs, sites } from "@/lib/db/schema";
import { searchTrafficFor } from "@/lib/dashboard/search-traffic";
import { createTestDb } from "../../helpers/db";

let db: Db;
let siteId: string;

beforeEach(async () => {
  db = await createTestDb();
  const [site] = await db.insert(sites).values({ accountId: "a1", url: "https://example.com", domain: "example.com" }).returning();
  siteId = site.id;
});

const total = (date: string, clicks: number, impressions: number) => ({ siteId, date, clicks, impressions, ctr: 0, position: 0 });
const daily = (localDate: string, status: "succeeded" | "failed") => ({ siteId, type: "daily" as const, mode: "paid" as const, status, tokenBudget: 1, localDate });

describe("searchTrafficFor", () => {
  it("returns the stored days oldest first", async () => {
    await db.insert(gscDailyTotals).values([total("2026-12-03", 4, 90), total("2026-12-01", 2, 50)]);
    const t = await searchTrafficFor(db, siteId);
    expect(t.points).toEqual([
      { date: "2026-12-01", clicks: 2, impressions: 50 },
      { date: "2026-12-03", clicks: 4, impressions: 90 },
    ]);
  });

  it("marks HUI on from the first successful daily check, ignoring failed ones", async () => {
    await db.insert(runs).values([daily("2026-12-02", "failed"), daily("2026-12-05", "succeeded"), daily("2026-12-07", "succeeded")]);
    expect((await searchTrafficFor(db, siteId)).huiSince).toBe("2026-12-05");
  });

  it("has no HUI date before any daily check ran", async () => {
    expect(await searchTrafficFor(db, siteId)).toEqual({ points: [], huiSince: null });
  });
});
