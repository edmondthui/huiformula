import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { gscConnections, gscWindows, sites, type GscRow } from "@/lib/db/schema";
import { OPPORTUNITY_MIN_IMPRESSIONS, bandFor, buildRankings } from "@/lib/dashboard/rankings";
import { createTestDb } from "../../helpers/db";

let db: Db;
let siteId: string;
beforeEach(async () => {
  db = await createTestDb();
  const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://example.com", domain: "example.com" }).returning();
  siteId = s.id;
});

const row = (query: string, over: Partial<GscRow> = {}): GscRow => ({ query, page: "https://example.com/a", clicks: 1, impressions: 10, ctr: 0.1, position: 5, ...over });
const connect = () => db.insert(gscConnections).values({ siteId, accountId: "acct", googleEmail: "g@example.com", property: "sc-domain:example.com", refreshTokenEnc: "x" });
const win = (window: "current" | "previous", rows: GscRow[]) =>
  db.insert(gscWindows).values({ siteId, window, startDate: window === "current" ? "2026-11-12" : "2026-10-15", endDate: window === "current" ? "2026-12-09" : "2026-11-11", rows });

describe("bandFor", () => {
  it("uses the boundaries 3.0, 3.01, 10.5, 20.01", () => {
    expect(bandFor(3.0)).toBe("1-3");
    expect(bandFor(3.01)).toBe("4-10");
    expect(bandFor(10)).toBe("4-10");
    expect(bandFor(10.5)).toBe("11-20");
    expect(bandFor(20)).toBe("11-20");
    expect(bandFor(20.01)).toBe("21+");
  });
});

describe("buildRankings", () => {
  it("is not_connected without an active connection with a property", async () => {
    expect((await buildRankings(db, siteId)).state).toBe("not_connected");
    await db.insert(gscConnections).values({ siteId, accountId: "acct", googleEmail: "g@example.com", property: null, refreshTokenEnc: "x" });
    expect((await buildRankings(db, siteId)).state).toBe("not_connected");
  });

  it("is not_connected when the connection is revoked", async () => {
    await db.insert(gscConnections).values({ siteId, accountId: "acct", googleEmail: "g@example.com", property: "p", status: "revoked", refreshTokenEnc: "x" });
    expect((await buildRankings(db, siteId)).state).toBe("not_connected");
  });

  it("is no_data_yet when connected without a current window", async () => {
    await connect();
    expect(await buildRankings(db, siteId)).toEqual({ state: "no_data_yet", window: null, truncated: false, rows: [] });
  });

  it("applies the opportunity threshold to bands 4-10 and 11-20 only", async () => {
    await connect();
    await win("current", [
      row("at", { position: 6, impressions: OPPORTUNITY_MIN_IMPRESSIONS }),
      row("below", { position: 6, impressions: OPPORTUNITY_MIN_IMPRESSIONS - 1 }),
      row("deep", { position: 15, impressions: 500 }),
      row("top", { position: 2, impressions: 500 }),
      row("far", { position: 30, impressions: 500 }),
    ]);
    const v = await buildRankings(db, siteId);
    const opp = Object.fromEntries(v.rows.map((r) => [r.query, r.opportunity]));
    expect(opp).toEqual({ at: true, below: false, deep: true, top: false, far: false });
  });

  it("aggregates per query: summed clicks/impressions, ctr, weighted position, top-clicks page", async () => {
    await connect();
    await win("current", [
      row("q", { page: "https://example.com/low", clicks: 2, impressions: 100, position: 8 }),
      row("q", { page: "https://example.com/high", clicks: 8, impressions: 300, position: 4 }),
      row("z", { clicks: 0, impressions: 0, position: 12 }),
    ]);
    const v = await buildRankings(db, siteId);
    const q = v.rows.find((r) => r.query === "q")!;
    expect(q).toMatchObject({ page: "https://example.com/high", clicks: 10, impressions: 400, ctr: 10 / 400, band: "4-10" });
    expect(q.position).toBeCloseTo((8 * 100 + 4 * 300) / 400);
    expect(v.rows.find((r) => r.query === "z")).toMatchObject({ ctr: 0, impressions: 0 });
  });

  it("opportunity uses summed impressions", async () => {
    await connect();
    await win("current", [row("q", { impressions: 60, position: 6 }), row("q", { page: "https://example.com/b", impressions: 60, position: 6 })]);
    expect((await buildRankings(db, siteId)).rows[0]).toMatchObject({ impressions: 120, opportunity: true });
  });

  it("aggregates the previous window the same way before matching", async () => {
    await connect();
    await win("current", [row("q", { clicks: 5 })]);
    await win("previous", [row("q", { clicks: 3, impressions: 100, position: 10 }), row("q", { page: "https://example.com/b", clicks: 1, impressions: 100, position: 20 })]);
    expect((await buildRankings(db, siteId)).rows[0].previous).toEqual({ position: 15, clicks: 4 });
  });

  it("matches the previous window by query, and reports absent and missing previous", async () => {
    await connect();
    await win("current", [row("kept", { clicks: 5 }), row("fresh", { clicks: 3 })]);
    await win("previous", [row("kept", { position: 9, clicks: 4 })]);
    const v = await buildRankings(db, siteId);
    const prev = Object.fromEntries(v.rows.map((r) => [r.query, r.previous]));
    expect(prev.kept).toEqual({ position: 9, clicks: 4 });
    expect(prev.fresh).toBe("not_in_top_1000");
    expect(v.window).toEqual({ start: "2026-11-12", end: "2026-12-09" });
  });

  it("uses no_previous_window when there is no previous window", async () => {
    await connect();
    await win("current", [row("q")]);
    expect((await buildRankings(db, siteId)).rows[0].previous).toBe("no_previous_window");
  });

  it("flags a 1,000-row current window as truncated", async () => {
    await connect();
    await win("current", Array.from({ length: 1000 }, (_, i) => row(`q${i}`)));
    const v = await buildRankings(db, siteId);
    expect(v.truncated).toBe(true);
    await db.delete(gscWindows);
    await win("current", [row("q")]);
    expect((await buildRankings(db, siteId)).truncated).toBe(false);
  });

  it("sorts by clicks desc, then impressions desc", async () => {
    await connect();
    await win("current", [row("a", { clicks: 1, impressions: 50 }), row("b", { clicks: 5, impressions: 10 }), row("c", { clicks: 1, impressions: 90 })]);
    expect((await buildRankings(db, siteId)).rows.map((r) => r.query)).toEqual(["b", "c", "a"]);
  });
});
