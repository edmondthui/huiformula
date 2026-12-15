import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { aiCredentials, articleTopics, gscConnections, runs, sites } from "@/lib/db/schema";
import { loadTopicsView, parseSuggestingSince, parseTopicFilters, topicsRunFinishedSince } from "@/lib/dashboard/topics";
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

describe("parseSuggestingSince", () => {
  const now = new Date("2026-12-14T12:00:00Z");
  const ms = (d: number) => String(now.getTime() + d);
  it("accepts q=suggesting with a since in the last 10 minutes (up to a minute ahead)", () => {
    expect(parseSuggestingSince({ q: "suggesting", since: ms(-60_000) }, now)).toEqual(new Date(now.getTime() - 60_000));
    expect(parseSuggestingSince({ q: "suggesting", since: ms(-10 * 60_000) }, now)).toEqual(new Date(now.getTime() - 10 * 60_000));
    expect(parseSuggestingSince({ q: "suggesting", since: ms(59_000) }, now)).not.toBeNull();
  });
  it("rejects other codes, stale, future, garbage and unsafe values", () => {
    expect(parseSuggestingSince({ q: "added", since: ms(0) }, now)).toBeNull();
    expect(parseSuggestingSince({ q: "suggesting" }, now)).toBeNull();
    expect(parseSuggestingSince({ q: "suggesting", since: ms(-10 * 60_000 - 1) }, now)).toBeNull();
    expect(parseSuggestingSince({ q: "suggesting", since: ms(61_000) }, now)).toBeNull();
    for (const bad of ["abc", "1e12", "-5", "12.5", "", " 1", "99999999999999999999"]) {
      expect(parseSuggestingSince({ q: "suggesting", since: bad }, now)).toBeNull();
    }
    expect(parseSuggestingSince({ q: "suggesting", since: [ms(0)] }, now)).toBeNull();
  });
});

describe("topicsRunFinishedSince", () => {
  const since = at(10);
  const add = (over: Partial<typeof runs.$inferInsert>) => db.insert(runs).values({ siteId, type: "topics", mode: "paid", tokenBudget: 1, ...over });
  it("true once a topics run of this site that started at or after since - 5s has succeeded or failed", async () => {
    expect(await topicsRunFinishedSince(db, siteId, since)).toBe(false);
    await add({ status: "succeeded", startedAt: new Date(since.getTime() - 6_000) }); // before the click
    await add({ status: "running", startedAt: new Date(since.getTime() + 1_000) }); // still going
    await add({ status: "failed", startedAt: since, siteId: otherSiteId }); // another site
    await add({ status: "succeeded", type: "daily", startedAt: since }); // not a topics run
    expect(await topicsRunFinishedSince(db, siteId, since)).toBe(false);
    await add({ status: "failed", startedAt: new Date(since.getTime() - 4_000) });
    expect(await topicsRunFinishedSince(db, siteId, since)).toBe(true);
  });
});
