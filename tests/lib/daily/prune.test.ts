import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import { deleteStaleInterviews, pruneSiteData, shopifyDaily } from "@/lib/daily/prune";
import type { Db } from "@/lib/db/client";
import { articles, articleTopics, connections, shopifyInstallations, shopifyPlanRemainders, shopifyWebhookEvents, dailyReadouts, interviewMessages, freeAuditClaims, gscDailyTotals, pageChanges, pageSnapshots, runs, session, sites, user, verification } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";
import { fakeShopify } from "../../helpers/fake-shopify";

const NOW = new Date("2026-12-13T03:17:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
});

async function addSite(domain = "example.com") {
  const [s] = await db.insert(sites).values({ accountId: "a", url: `https://${domain}`, domain }).returning();
  return s;
}
async function addRun(siteId: string, over: Partial<typeof runs.$inferInsert> = {}) {
  const [r] = await db.insert(runs).values({ siteId, type: "audit", mode: "paid", tokenBudget: 1, ...over }).returning();
  return r;
}
const snap = (runId: string, n = 1) => db.insert(pageSnapshots).values(Array.from({ length: n }, (_, i) => ({ runId, url: `https://x/${i}`, data: {} })));

describe("pruneSiteData", () => {
  it("keeps the latest 2 audit runs' snapshots per site (any status), deletes older ones", async () => {
    const a = await addSite("a.com");
    const b = await addSite("b.com");
    const a1 = await addRun(a.id, { startedAt: daysAgo(30), status: "succeeded" });
    const a2 = await addRun(a.id, { startedAt: daysAgo(20), status: "succeeded" });
    const a3 = await addRun(a.id, { startedAt: daysAgo(10), status: "failed" });
    const b1 = await addRun(b.id, { startedAt: daysAgo(40), status: "succeeded" });
    const daily = await addRun(a.id, { type: "daily", startedAt: daysAgo(1) });
    for (const r of [a1, a2, a3, b1, daily]) await snap(r.id, 2);

    const res = await pruneSiteData(db, NOW);
    expect(res.snapshots).toBe(2);
    const left = (await db.select().from(pageSnapshots)).map((s) => s.runId);
    expect(left.filter((id) => id === a1.id)).toHaveLength(0);
    for (const r of [a2, a3, b1, daily]) expect(left.filter((id) => id === r.id)).toHaveLength(2);
  });

  it("falls back to enqueuedAt, and a run with no timestamps does not displace a real one", async () => {
    const a = await addSite();
    const old = await addRun(a.id, { enqueuedAt: daysAgo(50) });
    const mid = await addRun(a.id, { startedAt: daysAgo(5) });
    const recent = await addRun(a.id, { enqueuedAt: daysAgo(2) });
    const never = await addRun(a.id, {});
    for (const r of [old, mid, recent, never]) await snap(r.id);
    await pruneSiteData(db, NOW);
    const left = (await db.select().from(pageSnapshots)).map((s) => s.runId).sort();
    expect(left).toEqual([mid.id, recent.id].sort());
  });

  it("deletes page_changes older than 90 days, keeps newer", async () => {
    const s = await addSite();
    const r = await addRun(s.id, { type: "daily" });
    await db.insert(pageChanges).values([
      { runId: r.id, siteId: s.id, url: "https://x/old", kind: "content_changed", createdAt: daysAgo(91) },
      { runId: r.id, siteId: s.id, url: "https://x/new", kind: "content_changed", createdAt: daysAgo(89) },
    ]);
    const res = await pruneSiteData(db, NOW);
    expect(res.changes).toBe(1);
    expect((await db.select().from(pageChanges)).map((c) => c.url)).toEqual(["https://x/new"]);
  });

  it("deletes readouts older than 90 days except each site's latest", async () => {
    const a = await addSite("a.com");
    const b = await addSite("b.com");
    const mk = async (siteId: string, days: number) => {
      const r = await addRun(siteId, { type: "daily" });
      const [row] = await db.insert(dailyReadouts).values({ runId: r.id, siteId, data: {}, createdAt: daysAgo(days) }).returning();
      return row;
    };
    const a200 = await mk(a.id, 200);
    const a100 = await mk(a.id, 100); // latest for a, but older than 90 days: kept
    const b95 = await mk(b.id, 95);
    const b10 = await mk(b.id, 10);
    const res = await pruneSiteData(db, NOW);
    expect(res.readouts).toBe(2); // a200 and b95
    const left = (await db.select().from(dailyReadouts)).map((x) => x.id).sort();
    expect(left).toEqual([a100.id, b10.id].sort());
    expect(left).not.toContain(a200.id);
    expect(left).not.toContain(b95.id);
  });

  it("deletes gsc_daily_totals older than 480 days only", async () => {
    const s = await addSite();
    await db.insert(gscDailyTotals).values([
      { siteId: s.id, date: "2025-08-01", clicks: 1, impressions: 1, ctr: 1, position: 1 }, // ~499 days
      { siteId: s.id, date: "2025-09-01", clicks: 1, impressions: 1, ctr: 1, position: 1 }, // ~468 days
    ]);
    await pruneSiteData(db, NOW);
    expect((await db.select().from(gscDailyTotals)).map((t) => t.date)).toEqual(["2025-09-01"]);
  });

  it("deletes more than one 5,000-row batch", async () => {
    const s = await addSite();
    const r = await addRun(s.id, { type: "daily" });
    const rows = Array.from({ length: 5100 }, (_, i) => ({ runId: r.id, siteId: s.id, url: `https://x/${i}`, kind: "content_changed" as const, createdAt: daysAgo(120) }));
    for (let i = 0; i < rows.length; i += 1000) await db.insert(pageChanges).values(rows.slice(i, i + 1000));
    expect((await pruneSiteData(db, NOW)).changes).toBe(5100);
    expect(await db.select().from(pageChanges)).toHaveLength(0);
  });

  it("deletes free_audit_claims older than 12 months, keeps newer ones", async () => {
    const s = await addSite();
    const r = await addRun(s.id);
    await db.insert(freeAuditClaims).values([
      { userId: "u-old", domain: "old.com", ip: "1.1.1.1", runId: r.id, createdAt: daysAgo(366), releasedAt: daysAgo(300) },
      { userId: "u-older", domain: "older.com", ip: "1.1.1.2", runId: r.id, createdAt: daysAgo(400) },
      { userId: "u-new", domain: "new.com", ip: "2.2.2.2", runId: r.id, createdAt: daysAgo(364) },
    ]);
    const res = await pruneSiteData(db, NOW);
    expect(res.claims).toBe(2);
    expect((await db.select().from(freeAuditClaims)).map((c) => c.userId)).toEqual(["u-new"]);
  });

  it("deletes expired sessions and verifications, keeps live ones", async () => {
    await db.insert(user).values({ id: "u1", name: "U", email: "u1@example.com" });
    const later = new Date(NOW.getTime() + 3_600_000);
    const earlier = new Date(NOW.getTime() - 1000);
    await db.insert(session).values([
      { id: "s-expired", token: "t1", userId: "u1", expiresAt: earlier, updatedAt: NOW },
      { id: "s-live", token: "t2", userId: "u1", expiresAt: later, updatedAt: NOW },
    ]);
    await db.insert(verification).values([
      { id: "v-expired", identifier: "a", value: "x", expiresAt: earlier },
      { id: "v-live", identifier: "b", value: "y", expiresAt: later },
    ]);
    const res = await pruneSiteData(db, NOW);
    expect(res.sessions).toBe(1);
    expect(res.verifications).toBe(1);
    expect((await db.select().from(session)).map((x) => x.id)).toEqual(["s-live"]);
    expect((await db.select().from(verification)).map((x) => x.id)).toEqual(["v-live"]);
    expect(await db.select().from(user)).toHaveLength(1);
  });

  describe("interview transcripts", () => {
    let n = 0;
    async function addArticle(siteId: string, over: Partial<typeof articles.$inferInsert>) {
      n += 1;
      const [t] = await db
        .insert(articleTopics)
        .values({ siteId, title: `T${n}`, targetQuery: `q${n}`, queryKey: `q${n}`, intent: "informational", source: "ai" })
        .returning();
      const [a] = await db.insert(articles).values({ siteId, topicId: t.id, status: "interviewing", ...over }).returning();
      return a;
    }
    const msg = (articleId: string, days: number) =>
      db.insert(interviewMessages).values({ articleId, role: "owner", content: "secret answer", createdAt: daysAgo(days) });

    it("deletes transcripts 90 days after publishing, keeps the article", async () => {
      const s = await addSite();
      const old = await addArticle(s.id, { status: "published", updatedAt: daysAgo(91) });
      const fresh = await addArticle(s.id, { status: "published", updatedAt: daysAgo(89) });
      const ready = await addArticle(s.id, { status: "ready", updatedAt: daysAgo(200) });
      for (const a of [old, fresh, ready]) await msg(a.id, 150);
      const res = await pruneSiteData(db, NOW);
      expect(res.transcripts).toBe(1);
      expect((await db.select().from(interviewMessages)).map((m) => m.articleId).sort()).toEqual([fresh.id, ready.id].sort());
      expect(await db.select().from(articles).where(eq(articles.id, old.id))).toHaveLength(1);
    });

    it("deletes abandoned interviews after 90 days, with the article row, and frees the topic and run link", async () => {
      const s = await addSite();
      const stale = await addArticle(s.id, { createdAt: daysAgo(200) });
      await msg(stale.id, 95);
      const run = await addRun(s.id, { type: "interview", articleId: stale.id });
      await db.update(articles).set({ runId: run.id }).where(eq(articles.id, stale.id));
      const active = await addArticle(s.id, { createdAt: daysAgo(200) });
      await msg(active.id, 95);
      await msg(active.id, 5); // latest message is recent
      const noMsgOld = await addArticle(s.id, { createdAt: daysAgo(91) });
      const noMsgNew = await addArticle(s.id, { createdAt: daysAgo(10) });

      const res = await pruneSiteData(db, NOW);
      expect(res.interviews).toBe(2);
      expect((await db.select().from(articles)).map((a) => a.id).sort()).toEqual([active.id, noMsgNew.id].sort());
      expect(await db.select().from(interviewMessages).where(eq(interviewMessages.articleId, stale.id))).toHaveLength(0);
      expect(noMsgOld.id).toBeTruthy();
      const [r] = await db.select().from(runs).where(eq(runs.id, run.id));
      expect(r.articleId).toBeNull();
    });

    it("re-checks each picked interview: one queued since it was picked is not deleted", async () => {
      const s = await addSite();
      const stale = await addArticle(s.id, { createdAt: daysAgo(200) });
      await msg(stale.id, 95);
      const movedOn = await addArticle(s.id, { createdAt: daysAgo(200) });
      await msg(movedOn.id, 95);
      // Picked while still an interview, then Write it now queued it.
      await db.update(articles).set({ status: "queued" }).where(eq(articles.id, movedOn.id));
      expect(await deleteStaleInterviews(db, [stale.id, movedOn.id], daysAgo(90))).toBe(1);
      expect((await db.select().from(articles)).map((a) => a.id)).toEqual([movedOn.id]);
      expect(await db.select().from(interviewMessages).where(eq(interviewMessages.articleId, movedOn.id))).toHaveLength(1);
    });
  });
});

describe("shopifyDaily and Shopify webhook events", () => {
  const SHOP = "hui-dev-test.myshopify.com";

  beforeEach(() => {
    vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("prune refreshes an installation near refresh expiry, re-checks each active Shopify connection and drops old webhook events", async () => {
    const shop = fakeShopify();
    vi.stubEnv("SHOPIFY_CLIENT_ID", shop.store.clientId);
    vi.stubEnv("SHOPIFY_CLIENT_SECRET", shop.store.clientSecret);
    vi.stubEnv("SHOPIFY_APP_HANDLE", "hui-seo");
    shop.addAppSubscription({ name: "HUI Starter", amount: "49.0" });
    shop.store.shopInfo.primaryHost = "store.example";
    await db.insert(shopifyInstallations).values({
      shopDomain: SHOP,
      shopGid: shop.store.shopInfo.id,
      appId: shop.store.clientId,
      scopes: shop.store.scope,
      status: "active",
      installedAt: daysAgo(70),
      shopPrimaryHost: "old.example",
      accessEnc: encryptSecret(shop.store.accessToken, SECRET_CONTEXT.shopifyAccessToken(SHOP)),
      refreshEnc: encryptSecret(shop.store.refreshToken, SECRET_CONTEXT.shopifyRefreshToken(SHOP)),
      tokenExpiresAt: new Date(NOW.getTime() + 3_000_000),
      // Ten days left: inside the 30-day keepalive window.
      refreshExpiresAt: new Date(NOW.getTime() + 10 * 86_400_000),
    });
    const s = await addSite("store.example");
    await db.insert(connections).values({ siteId: s.id, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] });
    await db.insert(shopifyWebhookEvents).values([
      { id: "old", topic: "app/uninstalled", shopDomain: SHOP, receivedAt: daysAgo(31) },
      { id: "new", topic: "app/uninstalled", shopDomain: SHOP, receivedAt: daysAgo(29) },
    ]);

    await pruneSiteData(db, NOW);
    expect((await db.select().from(shopifyWebhookEvents)).map((e) => e.id)).toEqual(["new"]);
    // Pruning alone is database-only.
    expect(shop.calls).toHaveLength(0);

    const res = await shopifyDaily(db, NOW, shop.fetch);
    expect(res).toMatchObject({ refreshed: 1, checked: 1, billingChecked: 1, billingFailed: 0 });
    const install = (await db.select().from(shopifyInstallations))[0];
    expect(install.refreshExpiresAt!.getTime()).toBeGreaterThan(NOW.getTime() + 80 * 86_400_000);
    expect(install.shopPrimaryHost).toBe("store.example");
    expect(shop.tokenCalls()).toHaveLength(1);
    expect(shop.graphqlCalls().map((c) => c.operation)).toEqual(["HuiShopRefresh", "HuiAppSubscriptions"]);
    expect((await db.select().from(connections))[0].lastCheckedAt).toBeInstanceOf(Date);
    // The store's plan, from the Admin API.
    expect((await db.select().from(shopifyInstallations))[0]).toMatchObject({ billingStatus: "active", billingPlan: "starter", billingCheckedAt: NOW });
  });
  it("the daily Shopify job ends remainders", async () => {
    // Database only: Shopify isn't configured, so no token or Admin API work runs.
    vi.stubEnv("SHOPIFY_CLIENT_ID", "");
    vi.stubEnv("SHOPIFY_CLIENT_SECRET", "");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const now = new Date();
    await db.insert(shopifyPlanRemainders).values([
      { accountId: "a", shopDomain: SHOP, plan: "pro", interval: "month", endsAt: new Date(now.getTime() - 1000) },
      { accountId: "b", shopDomain: SHOP, plan: "pro", interval: "month", endsAt: new Date(now.getTime() + 86_400_000) },
    ]);
    const res = await shopifyDaily(db, now, (async () => {
      throw new Error("no request expected");
    }) as never);
    expect(res).toMatchObject({ remaindersEnded: 1 });
    expect((await db.select().from(shopifyPlanRemainders)).map((r) => r.accountId)).toEqual(["b"]);
  });
});
