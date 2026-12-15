import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { aiCredentials, articleTopics, gscConnections, runs, sites } from "@/lib/db/schema";
import { loadTopicsView, parseTopicFilters } from "@/lib/dashboard/topics";
import { createTestDb } from "../../helpers/db";

let db: Db;
let siteId: string;
let otherSiteId: string;
const at = (h: number) => new Date(Date.UTC(2026, 11, 14, h));

async function topic(title: string, over: Partial<typeof articleTopics.$inferInsert> = {}): Promise<string> {
  const [row] = await db
    .insert(articleTopics)
    .values({ siteId, title, targetQuery: title.toLowerCase(), queryKey: title.toLowerCase(), intent: "informational", reason: `Why ${title}`, source: "ai", ...over })
    .returning({ id: articleTopics.id });
  return row.id;
}

beforeEach(async () => {
  db = await createTestDb();
  const [a, b] = await db
    .insert(sites)
    .values([
      { accountId: "acct", url: "https://shop.example/", domain: "shop.example" },
      { accountId: "acct", url: "https://other.example/", domain: "other.example" },
    ])
    .returning();
  siteId = a.id;
  otherSiteId = b.id;
});

describe("parseTopicFilters", () => {
  it("keeps known intent and status values and drops the rest", () => {
    expect(parseTopicFilters({ intent: "commercial", status: "rejected" })).toEqual({ intent: "commercial", status: "rejected" });
    expect(parseTopicFilters({ intent: "<x>", status: ["accepted"] })).toEqual({});
  });
});

describe("loadTopicsView", () => {
  it("default view: suggested first, then accepted, newest first within a status; rejected hidden; counts per status", async () => {
    await topic("Old suggested", { createdAt: at(1) });
    await topic("New suggested", { createdAt: at(3) });
    await topic("Accepted one", { status: "accepted", createdAt: at(5) });
    await topic("Rejected one", { status: "rejected", createdAt: at(6) });
    await db.insert(articleTopics).values({ siteId: otherSiteId, title: "Other", targetQuery: "other", queryKey: "other", intent: "commercial", source: "ai" });

    const view = await loadTopicsView(db, siteId, {});
    expect(view.topics.map((t) => t.title)).toEqual(["New suggested", "Old suggested", "Accepted one"]);
    expect(view.topics[0]).toMatchObject({ targetQuery: "new suggested", intent: "informational", reason: "Why New suggested", source: "ai", status: "suggested" });
    expect(view.counts).toEqual({ suggested: 2, accepted: 1, rejected: 1 });
    expect(view.latestRun).toBeNull();
    expect(view.hasKey).toBe(false);
    expect(view.gscConnected).toBe(false);
  });

  it("filters by status and by intent; counts follow the intent filter", async () => {
    await topic("Guide", { intent: "informational" });
    await topic("Best X", { intent: "commercial" });
    await topic("Rejected compare", { intent: "commercial", status: "rejected" });

    const rejected = await loadTopicsView(db, siteId, { status: "rejected" });
    expect(rejected.topics.map((t) => t.title)).toEqual(["Rejected compare"]);

    const commercial = await loadTopicsView(db, siteId, { intent: "commercial" });
    expect(commercial.topics.map((t) => t.title)).toEqual(["Best X"]);
    expect(commercial.counts).toEqual({ suggested: 1, accepted: 0, rejected: 1 });
  });

  it("latest topics run, AI key and an active Search Console connection", async () => {
    await db.insert(runs).values([
      { siteId, type: "topics", mode: "paid", tokenBudget: 1, status: "succeeded", startedAt: at(1) },
      { siteId, type: "topics", mode: "paid", tokenBudget: 1, status: "failed", error: "Topic suggestions didn't finish. Try again.", startedAt: at(2) },
      { siteId, type: "daily", mode: "paid", tokenBudget: 1, status: "running", startedAt: at(3) },
      { siteId: otherSiteId, type: "topics", mode: "paid", tokenBudget: 1, status: "running", startedAt: at(4) },
    ]);
    await db.insert(aiCredentials).values({ accountId: "acct", provider: "anthropic", model: "m", keyEnc: "x", keyLast4: "1234", validatedAt: at(0) });
    await db.insert(gscConnections).values({ siteId, accountId: "acct", googleEmail: "a@b.c", refreshTokenEnc: "x", status: "active" });

    const view = await loadTopicsView(db, siteId, {});
    expect(view.latestRun).toEqual({ status: "failed", error: "Topic suggestions didn't finish. Try again." });
    expect(view.hasKey).toBe(true);
    expect(view.gscConnected).toBe(true);
  });

  it("a revoked Search Console connection is not connected", async () => {
    await db.insert(gscConnections).values({ siteId, accountId: "acct", googleEmail: "a@b.c", refreshTokenEnc: "x", status: "revoked" });
    expect((await loadTopicsView(db, siteId, {})).gscConnected).toBe(false);
  });
});
