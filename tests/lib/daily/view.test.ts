import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSiteView } from "@/lib/daily/view";
import type { DailyReadout } from "@/lib/daily/readout-types";
import type { Db } from "@/lib/db/client";
import { dailyReadouts, gscConnections, runs, sites } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

let db: Db;
const NOW = new Date("2026-12-13T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
beforeEach(async () => {
  db = await createTestDb();
  vi.stubEnv("HUI_GSC_BETA_EMAILS", "beta@example.com");
});
afterEach(() => vi.unstubAllEnvs());

async function addSite(over: Partial<typeof sites.$inferInsert> = {}) {
  const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://example.com", domain: "example.com", dailyEnabled: true, ...over }).returning();
  return s;
}
const readout = (localDate: string, score: number | null): DailyReadout =>
  ({ localDate, score: { score, partial: false, categories: {}, carried: [] } }) as unknown as DailyReadout;
async function addDaily(siteId: string, localDate: string, score: number | null) {
  const [r] = await db.insert(runs).values({ siteId, type: "daily", mode: "paid", tokenBudget: 0, status: "succeeded", localDate }).returning();
  await db.insert(dailyReadouts).values({ runId: r.id, siteId, data: readout(localDate, score) });
}
const view = (siteId: string, account = "acct", email = "owner@example.com", beta = true) => buildSiteView(db, siteId, account, NOW, email, beta);

describe("buildSiteView", () => {
  it("returns null for a non-owner and for a malformed id", async () => {
    const s = await addSite();
    expect(await view(s.id, "someone-else")).toBeNull();
    expect(await view("nope")).toBeNull();
  });

  it("missedRun is null at 47h and set at 49h, with the last failure", async () => {
    const s = await addSite({ lastDailySuccessAt: hoursAgo(47) });
    expect((await view(s.id))?.missedRun).toBeNull();
    const s2 = await addSite({ lastDailySuccessAt: hoursAgo(49) });
    await db.insert(runs).values({ siteId: s2.id, type: "daily", mode: "paid", tokenBudget: 0, status: "failed", localDate: "2026-12-12", error: "HUI could not complete this run.", finishedAt: hoursAgo(5) });
    expect((await view(s2.id))?.missedRun).toEqual({ lastSuccessAt: hoursAgo(49).toISOString(), lastFailure: "HUI could not complete this run." });
  });

  it("non-beta owner with daily_enabled=true: not enabled, no missed-run warning", async () => {
    const s = await addSite({ lastDailySuccessAt: hoursAgo(72) });
    const v = await view(s.id, "acct", "owner@example.com", false);
    expect(v?.dailyEnabled).toBe(false);
    expect(v?.missedRun).toBeNull();
  });

  it("paused site (over the plan's site limit): not enabled, no missed-run warning", async () => {
    const s = await addSite({ lastDailySuccessAt: hoursAgo(72), pausedAt: hoursAgo(60) });
    const v = await view(s.id);
    expect(v?.dailyEnabled).toBe(false);
    expect(v?.missedRun).toBeNull();
  });

  it("no success yet: warns only while daily is enabled", async () => {
    const on = await addSite();
    const off = await addSite({ dailyEnabled: false });
    expect((await view(on.id))?.missedRun).toEqual({ lastSuccessAt: null, lastFailure: null });
    expect((await view(off.id))?.missedRun).toBeNull();
  });

  it("daily off with an old success: no missed-run warning (R19)", async () => {
    const s = await addSite({ dailyEnabled: false, lastDailySuccessAt: hoursAgo(72) });
    expect((await view(s.id))?.missedRun).toBeNull();
  });

  it("trend is oldest first, keeps null scores as null, and latestReadout is the newest", async () => {
    const s = await addSite({ lastDailySuccessAt: hoursAgo(1) });
    await addDaily(s.id, "2026-12-11", 70);
    await addDaily(s.id, "2026-12-12", null);
    await addDaily(s.id, "2026-12-13", 75);
    const v = await view(s.id);
    expect(v?.scoreTrend.map((p) => [p.localDate, p.score])).toEqual([["2026-12-11", 70], ["2026-12-12", null], ["2026-12-13", 75]]);
    expect(v?.latestReadout?.localDate).toBe("2026-12-13");
  });

  it("gsc state: coming_soon for non-beta, connect for beta, then pick_property / connected / revoked", async () => {
    const s = await addSite();
    expect((await view(s.id))?.gsc.state).toBe("coming_soon");
    expect((await view(s.id, "acct", "Beta@Example.com"))?.gsc.state).toBe("connect");

    const [c] = await db.insert(gscConnections).values({ siteId: s.id, accountId: "acct", googleEmail: "g@example.com", refreshTokenEnc: "x" }).returning();
    expect((await view(s.id))?.gsc).toEqual({ state: "pick_property", property: null, googleEmail: "g@example.com" });
    await db.update(gscConnections).set({ property: "sc-domain:example.com" });
    expect((await view(s.id))?.gsc.state).toBe("connected");
    await db.update(gscConnections).set({ status: "revoked" });
    expect((await view(s.id))?.gsc.state).toBe("revoked");
    expect(c.id).toBeTruthy();
  });
});
