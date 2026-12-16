import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { aiCredentials, articleCapUses, articleTopics, articles, connections, dailyReadouts, runs, shopifyInstallations, sites, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

vi.mock("@trigger.dev/sdk", () => ({
  task: (cfg: unknown) => cfg,
  AbortTaskRunError: class AbortTaskRunError extends Error {},
  idempotencyKeys: { create: vi.fn(async (k: string) => k) },
  tasks: { trigger: vi.fn() },
}));

import { articleAfterRun } from "@/lib/articles/autopilot";
import { ARTICLE_TOKEN_BUDGET } from "@/lib/articles/types";

const NOW = new Date("2027-01-15T12:00:00Z");
let db: Db;
let siteId: string;
let runId: string;
let n = 0;
const enqueue = vi.fn<(articleId: string, key: string) => Promise<void>>(async () => {});

async function addTopic(decidedAt: Date | null, status: "accepted" | "suggested" = "accepted", title = "Topic") {
  n += 1;
  const [t] = await db
    .insert(articleTopics)
    .values({ siteId, title, targetQuery: `q${n}`, queryKey: `q${n}`, intent: "informational", source: "manual", status, decidedAt })
    .returning();
  return t.id;
}

async function addRun(status: "succeeded" | "failed" = "succeeded") {
  const [r] = await db.insert(runs).values({ siteId, type: "daily", mode: "paid", status, tokenBudget: 1 }).returning();
  await db.insert(dailyReadouts).values({ runId: r.id, siteId, data: { localDate: "2027-01-15" } });
  return r.id;
}

const readoutOf = async (id: string) => ((await db.select().from(dailyReadouts).where(eq(dailyReadouts.runId, id)))[0].data as { articleAutopilot?: unknown });

beforeEach(async () => {
  vi.unstubAllEnvs();
  db = await createTestDb();
  enqueue.mockClear();
  vi.stubEnv("HUI_BETA_EMAILS", "owner@shop.example");
  await db.insert(user).values({ id: "acct", name: "Owner", email: "owner@shop.example", emailVerified: true });
  const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://shop.example/", domain: "shop.example", interviewsEnabled: false }).returning();
  siteId = s.id;
  await db.insert(aiCredentials).values({ accountId: "acct", provider: "anthropic", model: "m", keyEnc: "x", keyLast4: "abcd", validatedAt: new Date() });
  runId = await addRun();
});

describe("articleAfterRun", () => {
  it("drafts the oldest accepted topic when interviews are off", async () => {
    await addTopic(new Date("2027-01-10T00:00:00Z"), "accepted", "Newer");
    const oldest = await addTopic(new Date("2027-01-02T00:00:00Z"), "accepted", "Oldest");
    await addTopic(new Date("2026-12-01T00:00:00Z"), "suggested", "Not accepted");
    const res = await articleAfterRun(db, runId, NOW, enqueue);
    expect(res).toMatchObject({ outcome: "enqueued", title: "Oldest" });
    const [a] = await db.select().from(articles).where(eq(articles.siteId, siteId));
    expect(a).toMatchObject({ topicId: oldest, status: "queued", interviewSkipped: true });
    expect(enqueue).toHaveBeenCalledWith(a.id, `autopilot:${siteId}:2027-01-15:${a.id}`);
    expect((await readoutOf(runId)).articleAutopilot).toEqual(res);
  });

  it("at most one per local day: a second run produces one article and one enqueue", async () => {
    await addTopic(new Date("2027-01-02T00:00:00Z"));
    await addTopic(new Date("2027-01-03T00:00:00Z"));
    await articleAfterRun(db, runId, NOW, enqueue);
    const second = await addRun();
    expect(await articleAfterRun(db, second, new Date(NOW.getTime() + 3_600_000), enqueue)).toEqual({ outcome: "skipped", reason: "already_today" });
    expect(await db.select().from(articles).where(eq(articles.siteId, siteId))).toHaveLength(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect((await readoutOf(second)).articleAutopilot).toEqual({ outcome: "skipped", reason: "already_today" });
  });

  it("skips while an article of the site is queued or writing, even from another day", async () => {
    const t = await addTopic(new Date("2027-01-02T00:00:00Z"));
    await db.insert(articles).values({ siteId, topicId: t, status: "writing" });
    await addTopic(new Date("2027-01-03T00:00:00Z"));
    expect(await articleAfterRun(db, runId, NOW, enqueue)).toEqual({ outcome: "skipped", reason: "already_today" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("drafts again on the next local day", async () => {
    await addTopic(new Date("2027-01-02T00:00:00Z"));
    await addTopic(new Date("2027-01-03T00:00:00Z"));
    await articleAfterRun(db, runId, NOW, enqueue);
    await db.update(articles).set({ status: "ready", countsTowardCapAt: NOW });
    const next = await addRun();
    expect(await articleAfterRun(db, next, new Date(NOW.getTime() + 24 * 3_600_000), enqueue)).toMatchObject({ outcome: "enqueued" });
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it("the site's own timezone decides the local day", async () => {
    await db.update(sites).set({ timezone: "Pacific/Auckland" }).where(eq(sites.id, siteId));
    const t = await addTopic(new Date("2027-01-02T00:00:00Z"));
    await addTopic(new Date("2027-01-03T00:00:00Z"));
    // 2027-01-15T12:00Z is 01:00 on the 16th in Auckland; 2027-01-15T10:00Z is 23:00 on the 15th.
    await db.insert(articles).values({ siteId, topicId: t, status: "ready", countsTowardCapAt: new Date("2027-01-15T10:00:00Z") });
    expect(await articleAfterRun(db, runId, NOW, enqueue)).toMatchObject({ outcome: "enqueued" });
  });

  it("skips with interviews on, without touching the readout", async () => {
    await db.update(sites).set({ interviewsEnabled: true }).where(eq(sites.id, siteId));
    await addTopic(new Date());
    expect(await articleAfterRun(db, runId, NOW, enqueue)).toEqual({ outcome: "skipped", reason: "interviews_on" });
    expect((await readoutOf(runId)).articleAutopilot).toBeUndefined();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("skips when paused, not paid, or the run did not succeed", async () => {
    await addTopic(new Date());
    await db.update(sites).set({ pausedAt: NOW }).where(eq(sites.id, siteId));
    expect(await articleAfterRun(db, runId, NOW, enqueue)).toEqual({ outcome: "skipped", reason: "inactive" });
    await db.update(sites).set({ pausedAt: null }).where(eq(sites.id, siteId));
    expect(await articleAfterRun(db, await addRun("failed"), NOW, enqueue)).toEqual({ outcome: "skipped", reason: "inactive" });
    vi.stubEnv("HUI_BETA_EMAILS", "");
    expect(await articleAfterRun(db, runId, NOW, enqueue)).toEqual({ outcome: "skipped", reason: "inactive" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("a Shopify-paid site of an account with no Stripe plan gets autopilot articles", async () => {
    await addTopic(new Date());
    vi.stubEnv("HUI_BETA_EMAILS", "");
    expect(await articleAfterRun(db, runId, NOW, enqueue)).toEqual({ outcome: "skipped", reason: "inactive" });
    await db.insert(shopifyInstallations).values({ shopDomain: "hui-dev-test.myshopify.com", appId: "id", status: "active", installedAt: new Date(), billingStatus: "active" });
    await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    expect(await articleAfterRun(db, await addRun(), NOW, enqueue)).toMatchObject({ outcome: "enqueued" });
  });

  it("a Shopify-paid site of an account with no Stripe plan and no key of its own drafts on HUI's free key", async () => {
    await addTopic(new Date());
    vi.stubEnv("HUI_BETA_EMAILS", "");
    vi.stubEnv("HUI_FREE_PROVIDER", "google");
    vi.stubEnv("HUI_FREE_MODEL", "gemini-free");
    vi.stubEnv("HUI_FREE_API_KEY", "AIza-house-key");
    await db.delete(aiCredentials);
    await db.insert(shopifyInstallations).values({ shopDomain: "hui-dev-test.myshopify.com", appId: "id", status: "active", installedAt: new Date(), billingStatus: "active" });
    await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    expect(await articleAfterRun(db, runId, NOW, enqueue)).toMatchObject({ outcome: "enqueued" });
  });

  it("skips without a key", async () => {
    await addTopic(new Date());
    await db.delete(aiCredentials);
    expect(await articleAfterRun(db, runId, NOW, enqueue)).toEqual({ outcome: "skipped", reason: "no_key" });
  });

  it("skips when the key's monthly token cap has no room for an article", async () => {
    await addTopic(new Date());
    await db.update(aiCredentials).set({ monthlyTokenCap: ARTICLE_TOKEN_BUDGET - 1 });
    expect(await articleAfterRun(db, runId, NOW, enqueue)).toEqual({ outcome: "skipped", reason: "token_cap" });
    await db.update(aiCredentials).set({ monthlyTokenCap: ARTICLE_TOKEN_BUDGET + 1_000_000 });
    expect(await articleAfterRun(db, runId, NOW, enqueue)).toMatchObject({ outcome: "enqueued" });
  });

  it("skips at the plan's article cap for the month", async () => {
    // Agency (beta) allows 30 per site.
    for (let i = 0; i < 30; i++) {
      const t = await addTopic(new Date("2027-01-02T00:00:00Z"));
      const [a] = await db.insert(articles).values({ siteId, topicId: t, status: "published", countsTowardCapAt: new Date("2027-01-03T12:00:00Z") }).returning();
      await db.insert(articleCapUses).values({ siteId, articleId: a.id, countedAt: new Date("2027-01-03T12:00:00Z") });
    }
    await addTopic(new Date("2027-01-02T00:00:00Z"));
    expect(await articleAfterRun(db, runId, NOW, enqueue)).toEqual({ outcome: "skipped", reason: "article_cap" });
    expect((await readoutOf(runId)).articleAutopilot).toEqual({ outcome: "skipped", reason: "article_cap" });
  });

  it("skips accepted improve topics", async () => {
    await db.insert(articleTopics).values({ siteId, title: "Improve", targetQuery: "imp", queryKey: "imp", intent: "informational", source: "ai", status: "accepted", decidedAt: new Date(), kind: "improve", targetUrl: "https://shop.example/p" });
    expect(await articleAfterRun(db, runId, NOW, enqueue)).toEqual({ outcome: "skipped", reason: "no_topics" });
    expect(await db.select().from(articles).where(eq(articles.siteId, siteId))).toHaveLength(0);
  });

  it("skips when no accepted topic is left", async () => {
    const t = await addTopic(new Date());
    await db.insert(articles).values({ siteId, topicId: t, status: "failed" });
    await addTopic(new Date(), "suggested");
    expect(await articleAfterRun(db, runId, NOW, enqueue)).toEqual({ outcome: "skipped", reason: "no_topics" });
  });

  it("never throws; a failed enqueue frees the article and reports an error", async () => {
    await addTopic(new Date());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const boom = vi.fn(async () => {
      throw new TypeError("secret text");
    });
    expect(await articleAfterRun(db, runId, NOW, boom)).toEqual({ outcome: "skipped", reason: "error" });
    const [a] = await db.select().from(articles).where(eq(articles.siteId, siteId));
    expect(a.status).toBe("failed");
    expect(warn.mock.calls.flat().join(" ")).not.toContain("secret text");
    warn.mockRestore();
    expect(await articleAfterRun(db, "00000000-0000-0000-0000-000000000000", NOW, enqueue)).toEqual({ outcome: "skipped", reason: "inactive" });
  });

  it("a failed same-day article, then a second call, enqueues under a different key", async () => {
    await addTopic(new Date("2027-01-02T00:00:00Z"));
    await addTopic(new Date("2027-01-03T00:00:00Z"));
    await articleAfterRun(db, runId, NOW, enqueue);
    await db.update(articles).set({ status: "failed", countsTowardCapAt: null });
    expect(await articleAfterRun(db, await addRun(), NOW, enqueue)).toMatchObject({ outcome: "enqueued" });
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls[1][1]).not.toBe(enqueue.mock.calls[0][1]);
  });

  it("a readout-save failure still returns the real result", async () => {
    await addTopic(new Date("2027-01-02T00:00:00Z"), "accepted", "Only");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const update = vi.spyOn(db, "update").mockImplementation(() => {
      throw new RangeError("boom");
    });
    const res = await articleAfterRun(db, runId, NOW, enqueue);
    update.mockRestore();
    warn.mockRestore();
    expect(res).toMatchObject({ outcome: "enqueued", title: "Only" });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});
