import { describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { pageState, runs, sites } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

async function insertSite(db: Db) {
  const [site] = await db
    .insert(sites)
    .values({ accountId: "acct_1", url: "https://example.com", domain: "example.com" })
    .returning();
  return site;
}

describe("daily-loop schema", () => {
  it("rejects two daily runs for the same site and local date", async () => {
    const db = await createTestDb();
    const site = await insertSite(db);
    const values = {
      siteId: site.id,
      type: "daily" as const,
      mode: "paid" as const,
      tokenBudget: 0,
      localDate: "2026-12-13",
    };
    await db.insert(runs).values(values);
    await expect(db.insert(runs).values(values)).rejects.toThrow();
  });

  it("allows a daily run on a different date", async () => {
    const db = await createTestDb();
    const site = await insertSite(db);
    const base = { siteId: site.id, type: "daily" as const, mode: "paid" as const, tokenBudget: 0 };
    await db.insert(runs).values({ ...base, localDate: "2026-12-13" });
    await db.insert(runs).values({ ...base, localDate: "2026-12-14" });
  });

  it("allows multiple audit runs with null localDate", async () => {
    const db = await createTestDb();
    const site = await insertSite(db);
    const base = { siteId: site.id, type: "audit" as const, mode: "free" as const, tokenBudget: 1000 };
    await db.insert(runs).values(base);
    await db.insert(runs).values(base);
  });

  it("applies defaults for new site and run columns", async () => {
    const db = await createTestDb();
    const site = await insertSite(db);
    expect(site.dailyEnabled).toBe(false);
    expect(site.timezone).toBe("UTC");
    expect(site.dailyHour).toBe(5);
    expect(site.lastDailySuccessAt).toBeNull();
    expect(site.dailyFailureNotifiedAt).toBeNull();
    const [run] = await db
      .insert(runs)
      .values({ siteId: site.id, type: "audit", mode: "free", tokenBudget: 1 })
      .returning();
    expect(run.full).toBe(false);
    expect(run.localDate).toBeNull();
    expect(run.usage).toBeNull();
  });

  it("rejects a duplicate (siteId, url) in page_state", async () => {
    const db = await createTestDb();
    const site = await insertSite(db);
    const row = { siteId: site.id, url: "https://example.com/a", snapshot: {} as never };
    await db.insert(pageState).values(row);
    await expect(db.insert(pageState).values(row)).rejects.toThrow();
  });
});
