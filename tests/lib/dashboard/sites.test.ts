import { beforeEach, describe, expect, it } from "vitest";
import type { DailyReadout } from "@/lib/daily/readout-types";
import type { Db } from "@/lib/db/client";
import { articleTopics, articles, auditReports, changeItems, dailyReadouts, gscConnections, runs, sites } from "@/lib/db/schema";
import { DAILY_RUN_PAUSED_MESSAGE } from "@/lib/daily/run-display";
import { latestAuditFor, listSiteCards } from "@/lib/dashboard/sites";
import { createTestDb } from "../../helpers/db";

let db: Db;
const NOW = new Date("2026-12-13T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
beforeEach(async () => {
  db = await createTestDb();
});

async function addSite(over: Partial<typeof sites.$inferInsert> = {}) {
  const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://example.com", domain: "example.com", ...over }).returning();
  return s;
}
const readout = (localDate: string, score: number | null, over: Partial<DailyReadout> = {}): DailyReadout =>
  ({ localDate, reachability: "ok", notMeasured: [], score: { score, partial: false, categories: {}, carried: [] }, ...over }) as unknown as DailyReadout;
async function addDaily(siteId: string, localDate: string, data: DailyReadout, status: "succeeded" | "failed" = "succeeded") {
  const [r] = await db.insert(runs).values({ siteId, type: "daily", mode: "paid", tokenBudget: 0, status, localDate, finishedAt: hoursAgo(1) }).returning();
  if (status === "succeeded") await db.insert(dailyReadouts).values({ runId: r.id, siteId, data });
  return r;
}
async function addAudit(siteId: string, score: number | null, finishedAt: Date) {
  const [r] = await db.insert(runs).values({ siteId, type: "audit", mode: "free", tokenBudget: 0, status: "succeeded", finishedAt }).returning();
  await db.insert(auditReports).values({ runId: r.id, score, partial: false, categoryScores: {}, actionPlan: [], notMeasured: [] });
  return r;
}

describe("listSiteCards", () => {
  it("returns only the owner's sites, ordered by domain then created, without merging duplicates", async () => {
    await addSite({ domain: "b.com" });
    const a1 = await addSite({ domain: "a.com", createdAt: hoursAgo(5) });
    const a2 = await addSite({ domain: "a.com", createdAt: hoursAgo(2) });
    await addSite({ accountId: "other", domain: "a.com" });
    const cards = await listSiteCards(db, "acct", NOW, true);
    expect(cards.map((c) => c.siteId)).toEqual([a1.id, a2.id, cards[2].siteId]);
    expect(cards.map((c) => c.domain)).toEqual(["a.com", "a.com", "b.com"]);
    expect(await listSiteCards(db, "nobody", NOW, true)).toEqual([]);
  });

  it("never-audited site has a null score and no latest audit", async () => {
    await addSite();
    const [c] = await listSiteCards(db, "acct", NOW, true);
    expect(c.score).toBeNull();
    expect(c.scoreReason).toBeNull();
    expect(c.daily.lastRunStatus).toBeNull();
    expect(c.daily.lastRunAt).toBeNull();
    expect(await latestAuditFor(db, c.siteId)).toBeNull();
  });

  it("uses the audit score when there is no daily readout, picking the latest audit", async () => {
    const s = await addSite();
    await addAudit(s.id, 50, hoursAgo(100));
    const latest = await addAudit(s.id, 62, hoursAgo(10));
    const [c] = await listSiteCards(db, "acct", NOW, true);
    expect(c.score).toEqual({ value: 62, partial: false, source: "audit", at: hoursAgo(10).toISOString() });
    expect(await latestAuditFor(db, s.id)).toEqual({ runId: latest.id, score: 62, partial: false, at: hoursAgo(10).toISOString() });
  });

  it("non-beta owner with daily_enabled=true: not enabled, not missed", async () => {
    await addSite({ dailyEnabled: true });
    const [c] = await listSiteCards(db, "acct", NOW, false);
    expect(c.daily.enabled).toBe(false);
    expect(c.daily.missed).toBe(false);
  });

  it("audit-sourced null score carries the audit's first not-measured reason", async () => {
    const s = await addSite();
    const [r] = await db.insert(runs).values({ siteId: s.id, type: "audit", mode: "free", tokenBudget: 0, status: "succeeded", finishedAt: hoursAgo(2) }).returning();
    await db.insert(auditReports).values({ runId: r.id, score: null, partial: false, categoryScores: {}, actionPlan: [], notMeasured: [{ what: "Site", reason: "HUI couldn't reach the site" }] });
    const [c] = await listSiteCards(db, "acct", NOW, true);
    expect(c.score).toMatchObject({ value: null, source: "audit" });
    expect(c.scoreReason).toBe("HUI couldn't reach the site");
  });

  it("prefers the latest daily score over the audit score", async () => {
    const s = await addSite({ dailyEnabled: true, lastDailySuccessAt: hoursAgo(1) });
    await addAudit(s.id, 62, hoursAgo(10));
    await addDaily(s.id, "2026-12-12", readout("2026-12-12", 70));
    await addDaily(s.id, "2026-12-13", readout("2026-12-13", 75));
    const [c] = await listSiteCards(db, "acct", NOW, true);
    expect(c.score).toEqual({ value: 75, partial: false, source: "daily", at: "2026-12-13" });
    expect(c.scoreReason).toBeNull();
    expect(c.daily).toMatchObject({ enabled: true, lastRunStatus: "succeeded", missed: false });
  });

  it("null daily score keeps value null (not the audit score) and explains why", async () => {
    const s = await addSite();
    await addAudit(s.id, 62, hoursAgo(10));
    await addDaily(s.id, "2026-12-13", readout("2026-12-13", null, { reachability: "blocked", notMeasured: [{ what: "Site", reason: "robots.txt disallowed HUI." }] }));
    const [c] = await listSiteCards(db, "acct", NOW, true);
    expect(c.score?.value).toBeNull();
    expect(c.score?.source).toBe("daily");
    expect(c.scoreReason).toBe("robots.txt disallowed HUI.");
  });

  it("falls back to fixed copy per reachability when the readout gives no reason", async () => {
    const a = await addSite({ domain: "a.com" });
    const b = await addSite({ domain: "b.com" });
    await addDaily(a.id, "2026-12-13", readout("2026-12-13", null, { reachability: "unreachable" }));
    await addDaily(b.id, "2026-12-13", readout("2026-12-13", null, { reachability: "blocked" }));
    const cards = await listSiteCards(db, "acct", NOW, true);
    expect(cards[0].scoreReason).toBe("HUI couldn't reach the site");
    expect(cards[1].scoreReason).toBe("The site blocked HUI's crawler");
  });

  it("a run refused because the site was paused shows as skipped, not succeeded", async () => {
    const s = await addSite({ dailyEnabled: true });
    await db.insert(runs).values({ siteId: s.id, type: "daily", mode: "paid", tokenBudget: 0, status: "succeeded", error: DAILY_RUN_PAUSED_MESSAGE, localDate: "2026-12-13", finishedAt: hoursAgo(1) });
    const [c] = await listSiteCards(db, "acct", NOW, true);
    expect(c.daily.lastRunStatus).toBe("skipped");
  });

  it("reports the last daily run status even when it failed, while the score stays from the last success", async () => {
    const s = await addSite({ dailyEnabled: true, lastDailySuccessAt: hoursAgo(30) });
    await addDaily(s.id, "2026-12-12", readout("2026-12-12", 70));
    await addDaily(s.id, "2026-12-13", readout("2026-12-13", null), "failed");
    const [c] = await listSiteCards(db, "acct", NOW, true);
    expect(c.daily.lastRunStatus).toBe("failed");
    expect(c.daily.lastRunAt).toBe(hoursAgo(1).toISOString());
    expect(c.score?.value).toBe(70);
  });

  it("missed only when daily is enabled and the last success is over 48h (or never)", async () => {
    await addSite({ domain: "a.com", dailyEnabled: true, lastDailySuccessAt: hoursAgo(47) });
    await addSite({ domain: "b.com", dailyEnabled: true, lastDailySuccessAt: hoursAgo(49) });
    await addSite({ domain: "c.com", dailyEnabled: true });
    await addSite({ domain: "d.com", dailyEnabled: false, lastDailySuccessAt: hoursAgo(200) });
    const cards = await listSiteCards(db, "acct", NOW, true);
    expect(cards.map((c) => c.daily.missed)).toEqual([false, true, true, false]);
  });

  it("gscConnected only for an active connection with a property", async () => {
    const mk = async (domain: string, conn: Partial<typeof gscConnections.$inferInsert> | null) => {
      const s = await addSite({ domain });
      if (conn) await db.insert(gscConnections).values({ siteId: s.id, accountId: "acct", googleEmail: "g@example.com", refreshTokenEnc: "x", ...conn });
    };
    await mk("a.com", { status: "active", property: "sc-domain:a.com" });
    await mk("b.com", { status: "active", property: null });
    await mk("c.com", { status: "revoked", property: "sc-domain:c.com" });
    await mk("d.com", null);
    const cards = await listSiteCards(db, "acct", NOW, true);
    expect(cards.map((c) => c.gscConnected)).toEqual([true, false, false, false]);
  });

  it("a paused site is marked paused and its daily checks show as off", async () => {
    await addSite({ domain: "a.com", dailyEnabled: true });
    await addSite({ domain: "b.com", dailyEnabled: true, pausedAt: hoursAgo(1) });
    const [a, b] = await listSiteCards(db, "acct", NOW, true);
    expect([a.paused, a.daily.enabled]).toEqual([false, true]);
    expect([b.paused, b.daily.enabled]).toEqual([true, false]);
  });

  it("counts items waiting for review, for owners with paid access only", async () => {
    const a = await addSite({ domain: "a.com" });
    await addSite({ domain: "b.com" });
    const target = { url: "https://a.com/", objectType: "post" as const, objectId: 1 };
    await db.insert(changeItems).values([
      { siteId: a.id, type: "seo_title", target, targetKey: "k1", proposedValue: "x", reason: "r", mode: "wordpress", status: "pending" },
      { siteId: a.id, type: "meta_description", target, targetKey: "k2", proposedValue: "x", reason: "r", mode: "wordpress", status: "pending" },
      { siteId: a.id, type: "image_alt", target, targetKey: "k3", proposedValue: "x", reason: "r", mode: "wordpress", status: "applied" },
    ]);
    expect((await listSiteCards(db, "acct", NOW, true)).map((c) => c.toReview)).toEqual([2, 0]);
    expect((await listSiteCards(db, "acct", NOW, false)).map((c) => c.toReview)).toEqual([0, 0]);
  });

  it("counts ready articles per site", async () => {
    const a = await addSite({ domain: "a.com" });
    await addSite({ domain: "b.com" });
    const mk = async (status: "ready" | "failed", n: number) => {
      const [t] = await db.insert(articleTopics).values({ siteId: a.id, title: `T${n}`, targetQuery: `q${n}`, queryKey: `q${n}`, intent: "informational", source: "manual", status: "accepted" }).returning();
      await db.insert(articles).values({ siteId: a.id, topicId: t.id, status });
    };
    await mk("ready", 1);
    await mk("ready", 2);
    await mk("failed", 3);
    expect((await listSiteCards(db, "acct", NOW, true)).map((c) => c.articlesWaiting)).toEqual([2, 0]);
  });
});
