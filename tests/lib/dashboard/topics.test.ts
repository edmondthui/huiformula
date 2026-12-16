import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { aiCredentials, articleTopics, articles, gscConnections, gscWindows, runs, sites } from "@/lib/db/schema";
import { loadTopicsView, parseSuggestingSince, parseTopicFilters, parseTopicLimit, topicsRunFinishedSince } from "@/lib/dashboard/topics";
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

describe("parseTopicFilters kind", () => {
  it("keeps a known kind and drops an unknown one", () => {
    expect(parseTopicFilters({ kind: "improve" })).toEqual({ kind: "improve" });
    expect(parseTopicFilters({ kind: "bogus" })).toEqual({});
  });
});

describe("loadTopicsView kind, page and position", () => {
  it("returns kind, urls and the best current-window position for the page and query", async () => {
    await topic("Cold brew", {
      kind: "improve",
      targetUrl: "https://www.shop.example/blog/cold-brew/",
      targetKey: "shop.example/blog/cold-brew",
      queryKey: "cold brew",
      targetQuery: "cold brew",
    });
    await topic("Kit guide", { supportsUrl: "https://shop.example/products/kit", queryKey: "kit guide" });
    const row = (query: string, page: string, position: number) => ({ query, page, clicks: 1, impressions: 10, ctr: 0.1, position });
    await db.insert(gscWindows).values([
      {
        siteId,
        window: "current",
        startDate: "2026-11-12",
        endDate: "2026-12-09",
        rows: [row("Cold  Brew", "https://shop.example/blog/cold-brew", 14.4), row("cold brew", "https://shop.example/blog/cold-brew?x=1", 20), row("cold brew", "https://shop.example/blog/other", 2)],
      },
      { siteId, window: "previous", startDate: "2026-10-15", endDate: "2026-11-11", rows: [row("cold brew", "https://shop.example/blog/cold-brew", 1)] },
    ]);
    const view = await loadTopicsView(db, siteId, {});
    const improve = view.topics.find((t) => t.title === "Cold brew")!;
    expect(improve).toMatchObject({ kind: "improve", targetUrl: "https://www.shop.example/blog/cold-brew/", supportsUrl: null, position: 14.4 });
    const support = view.topics.find((t) => t.title === "Kit guide")!;
    expect(support).toMatchObject({ kind: "new", targetUrl: null, supportsUrl: "https://shop.example/products/kit", position: null });
  });

  it("skips malformed Search Console rows when finding the position", async () => {
    await topic("Cold brew", { kind: "improve", targetUrl: "https://shop.example/blog/cold-brew", targetKey: "shop.example/blog/cold-brew", queryKey: "cold brew", targetQuery: "cold brew" });
    const good = { query: "cold brew", page: "https://shop.example/blog/cold-brew", clicks: 1, impressions: 10, ctr: 0.1, position: 9 };
    const bad = [
      { ...good, query: null },
      { ...good, page: 42 },
      { ...good, position: "3" },
      { ...good, position: null },
      null,
    ];
    await db.insert(gscWindows).values({ siteId, window: "current", startDate: "2026-11-12", endDate: "2026-12-09", rows: [...bad, good] as never });
    const view = await loadTopicsView(db, siteId, {});
    expect(view.topics[0]).toMatchObject({ title: "Cold brew", position: 9 });
  });

  it("the kind filter narrows the list and the counts", async () => {
    await topic("A new", { createdAt: at(1) });
    await topic("B improve", { kind: "improve", targetUrl: "https://shop.example/a", targetKey: "shop.example/a", status: "accepted", createdAt: at(2) });
    const view = await loadTopicsView(db, siteId, { kind: "improve" });
    expect(view.topics.map((t) => t.title)).toEqual(["B improve"]);
    expect(view.counts).toEqual({ suggested: 0, accepted: 1, rejected: 0 });
  });
});

describe("parseTopicLimit", () => {
  it("defaults to 100 and takes whole hundreds up to 1000", () => {
    expect(parseTopicLimit({})).toBe(100);
    expect(parseTopicLimit({ limit: "200" })).toBe(200);
    expect(parseTopicLimit({ limit: "1000" })).toBe(1000);
  });
  it("clamps and rounds down to the step; anything else is 100", () => {
    expect(parseTopicLimit({ limit: "5000" })).toBe(1000);
    expect(parseTopicLimit({ limit: "99999999999999999999999" })).toBe(1000);
    expect(parseTopicLimit({ limit: "50" })).toBe(100);
    expect(parseTopicLimit({ limit: "0" })).toBe(100);
    expect(parseTopicLimit({ limit: "250" })).toBe(200);
    for (const bad of ["abc", "-200", "200.5", "1e3", "", " 200", "0x100"]) expect(parseTopicLimit({ limit: bad })).toBe(100);
    expect(parseTopicLimit({ limit: ["300"] })).toBe(100);
  });
});

describe("loadTopicsView", () => {
  it("returns at most `limit` topics and whether there are more; counts stay whole", async () => {
    for (let i = 0; i < 5; i++) await topic(`T${i}`, { createdAt: at(i) });
    const two = await loadTopicsView(db, siteId, {}, 2);
    expect(two.topics.map((t) => t.title)).toEqual(["T4", "T3"]);
    expect(two.hasMore).toBe(true);
    expect(two.counts.suggested).toBe(5);
    const five = await loadTopicsView(db, siteId, {}, 5);
    expect(five.topics).toHaveLength(5);
    expect(five.hasMore).toBe(false);
  });

  it("each topic carries its article, if one was started", async () => {
    const withArticle = await topic("Has article", { status: "accepted", createdAt: at(1) });
    await topic("No article", { status: "accepted", createdAt: at(2) });
    const [a] = await db.insert(articles).values({ siteId, topicId: withArticle, status: "ready" }).returning({ id: articles.id });
    const view = await loadTopicsView(db, siteId, {});
    expect(view.topics.map((t) => [t.title, t.article])).toEqual([
      ["No article", null],
      ["Has article", { id: a.id, status: "ready" }],
    ]);
  });

  it("defaults to 100 topics", async () => {
    await db.insert(articleTopics).values(
      Array.from({ length: 101 }, (_, i) => ({ siteId, title: `T${i}`, targetQuery: `t${i}`, queryKey: `t${i}`, intent: "informational" as const, source: "ai" as const })),
    );
    const view = await loadTopicsView(db, siteId, {});
    expect(view.topics).toHaveLength(100);
    expect(view.hasMore).toBe(true);
  });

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

  it("a queued topics run (not started yet) is the latest run", async () => {
    await db.insert(runs).values([
      { siteId, type: "topics", mode: "paid", tokenBudget: 1, status: "succeeded", startedAt: at(1), enqueuedAt: at(1) },
      { siteId, type: "topics", mode: "paid", tokenBudget: 1, status: "queued", enqueuedAt: at(2) },
    ]);
    expect((await loadTopicsView(db, siteId, {})).latestRun).toEqual({ status: "queued", error: null });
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
  it("counts a run that failed before it started (reaped, hand-off failed) by its enqueue time", async () => {
    await add({ status: "failed", enqueuedAt: new Date(since.getTime() - 6_000) }); // before the click
    expect(await topicsRunFinishedSince(db, siteId, since)).toBe(false);
    await add({ status: "failed", enqueuedAt: new Date(since.getTime() + 1_000) });
    expect(await topicsRunFinishedSince(db, siteId, since)).toBe(true);
  });
});
