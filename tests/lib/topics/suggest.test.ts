import type { generateText, LanguageModel } from "ai";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TokenBudget } from "@/lib/ai/budget";
import type { PageSnapshot } from "@/lib/crawl/types";
import type { Db } from "@/lib/db/client";
import { aiCredentials, articleTopics, gscWindows, pageSnapshots, runs, sites, type GscRow } from "@/lib/db/schema";
import { TOPICS_SYSTEM } from "@/lib/topics/prompts";
import { buildTopicContext, cleanTopicFields, suggestTopics, TOPICS_TOKEN_BUDGET, validateTopics, type TopicContext } from "@/lib/topics/suggest";
import { queryKey } from "@/lib/topics/types";
import { createTestDb } from "../../helpers/db";

const ORIGIN = "https://brew.example";
const MODEL = { id: "m" } as unknown as LanguageModel;
type Generate = typeof generateText;
type Call = { system: string; prompt: string; maxOutputTokens: number };
type RawTopic = { title: string; targetQuery: string; intent: "informational" | "navigational" | "commercial" | "transactional"; reason: string };

let db: Db;
let siteId: string;
let runId: string;

function snap(path: string, over: Partial<PageSnapshot> = {}): PageSnapshot {
  return {
    url: `${ORIGIN}${path}`, status: 200, redirectChain: [], contentType: "text/html", title: null, metaDescription: null,
    canonical: null, robotsMeta: null, xRobotsTag: null, h1: [], h2: [], h3: [], wordCount: 400, textSample: "", internalLinks: [],
    externalLinks: [], images: [], jsonLd: [], hreflang: [], lang: "en", contentHash: path, isHttps: true, mixedContent: [], truncated: false, ...over,
  };
}

const topic = (title: string, targetQuery: string, over: Partial<RawTopic> = {}): RawTopic => ({
  title, targetQuery, intent: "informational", reason: "People search for this.", ...over,
});

function fakeGenerate(topics: RawTopic[]) {
  const calls: Call[] = [];
  const generate = vi.fn(async (opts: Call) => {
    calls.push(opts);
    return { output: { topics }, usage: { inputTokens: 500, outputTokens: 500 } };
  }) as unknown as Generate;
  return { generate, calls };
}

const suggest = (generate: Generate, over: Partial<Parameters<typeof suggestTopics>[1]> = {}) =>
  suggestTopics(db, { siteId, accountId: "acct", runId, budget: new TokenBudget(TOPICS_TOKEN_BUDGET), model: MODEL, generate, ...over });

async function crawlRun(type: "audit" | "daily", pages: PageSnapshot[], status: "succeeded" | "failed" = "succeeded", finishedAt = new Date()) {
  const [r] = await db.insert(runs).values({ siteId, type, mode: "free", status, tokenBudget: 0, startedAt: finishedAt, finishedAt }).returning();
  if (pages.length) await db.insert(pageSnapshots).values(pages.map((p) => ({ runId: r.id, url: p.url, data: p })));
  return r.id;
}

const gscRow = (query: string, impressions: number, position: number, page = `${ORIGIN}/`): GscRow => ({ query, page, clicks: 0, impressions, ctr: 0, position });

const ctx = (over: Partial<TopicContext> = {}): TopicContext => ({ siteUrl: `${ORIGIN}/`, businessType: null, pages: [], queries: [], existingQueries: [], ...over });

beforeEach(async () => {
  db = await createTestDb();
  const [s] = await db.insert(sites).values({ accountId: "acct", url: `${ORIGIN}/`, domain: "brew.example" }).returning();
  siteId = s.id;
  const [r] = await db
    .insert(runs)
    .values({ siteId, type: "topics", mode: "paid", status: "running", tokenBudget: TOPICS_TOKEN_BUDGET, startedAt: new Date() })
    .returning();
  runId = r.id;
  await db.insert(aiCredentials).values({ accountId: "acct", provider: "anthropic", model: "m", keyEnc: "x", keyLast4: "abcd", validatedAt: new Date() });
});

describe("suggestTopics", () => {
  it("inserts validated suggestions as suggested/ai with the run id", async () => {
    const { generate, calls } = fakeGenerate([
      topic("How long does cold brew last", "cold brew shelf life"),
      topic("Best grinders for cold brew", "Best Cold Brew Grinder", { intent: "commercial" }),
      topic("Buy cold brew concentrate", "buy cold brew concentrate", { intent: "transactional" }),
    ]);
    const res = await suggest(generate);
    expect(res).toEqual({ outcome: "ran", inserted: 3 });
    expect(calls).toHaveLength(1);
    expect(calls[0].system).toBe(TOPICS_SYSTEM);
    expect(calls[0].maxOutputTokens).toBe(4_000);
    const rows = await db.select().from(articleTopics).where(eq(articleTopics.siteId, siteId));
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.status).toBe("suggested");
      expect(row.source).toBe("ai");
      expect(row.sourceRunId).toBe(runId);
    }
    const grinder = rows.find((r) => r.intent === "commercial")!;
    expect(grinder.targetQuery).toBe("best cold brew grinder");
    expect(grinder.queryKey).toBe("best cold brew grinder");
  });

  it("dedupes within a batch and against existing keys", async () => {
    await db.insert(articleTopics).values({
      siteId, title: "Old", targetQuery: "cold brew shelf life", queryKey: "cold brew shelf life", intent: "informational", source: "ai", status: "rejected",
    });
    const { generate } = fakeGenerate([
      topic("Cold Brew Shelf Life", "Cold Brew Shelf Life"),
      topic("Does cold brew go bad", "cold brew shelf-life?"),
      topic("Iced coffee vs cold brew", "iced coffee vs cold brew", { intent: "commercial" }),
      topic("Iced coffee or cold brew?", "Iced Coffee VS Cold Brew"),
    ]);
    const res = await suggest(generate);
    expect(res).toEqual({ outcome: "ran", inserted: 1 });
    const rows = await db.select().from(articleTopics).where(eq(articleTopics.siteId, siteId));
    const shelf = rows.filter((r) => r.queryKey === "cold brew shelf life");
    expect(shelf).toHaveLength(1);
    expect(shelf[0].status).toBe("rejected");
    const iced = rows.filter((r) => r.queryKey === "iced coffee vs cold brew");
    expect(iced).toHaveLength(1);
    expect(iced[0].title).toBe("Iced coffee vs cold brew");
  });

  it("drops topics matching an existing page title or H1", async () => {
    await crawlRun("audit", [snap("/guide/", { title: "Cold Brew Guide", h1: ["How to Make Cold Brew"] })]);
    const { generate } = fakeGenerate([
      topic("A cold brew guide", "cold brew guide"),
      topic("Making cold brew at home", "how to make cold brew!"),
      topic("Cold brew ratio", "cold brew ratio"),
    ]);
    const res = await suggest(generate);
    expect(res).toEqual({ outcome: "ran", inserted: 1 });
    const rows = await db.select().from(articleTopics);
    expect(rows.map((r) => r.targetQuery)).toEqual(["cold brew ratio"]);
  });

  it("drops over-length and empty fields, keeps the rest", async () => {
    const { generate } = fakeGenerate([
      topic("x".repeat(121), "long title query"),
      topic("   ", "empty title query"),
      topic("Empty query", "  "),
      topic("Reason too long", "reason query", { reason: "r".repeat(301) }),
      topic("Script title <script>alert(1)</script>", "script query"),
      topic("y".repeat(120), "kept query", { reason: "" }),
    ]);
    const res = await suggest(generate);
    expect(res).toEqual({ outcome: "ran", inserted: 1 });
    const [row] = await db.select().from(articleTopics);
    expect(row.targetQuery).toBe("kept query");
    expect(row.reason).toBe("");
  });

  it("returns no_key without a model and makes no call", async () => {
    const { generate } = fakeGenerate([topic("A", "a")]);
    expect(await suggest(generate, { model: null })).toEqual({ outcome: "no_key", inserted: 0 });
    expect(generate).not.toHaveBeenCalled();
  });

  it("returns no_key without a credential row and makes no call", async () => {
    await db.delete(aiCredentials);
    const { generate } = fakeGenerate([topic("A", "a")]);
    expect(await suggest(generate)).toEqual({ outcome: "no_key", inserted: 0 });
    expect(generate).not.toHaveBeenCalled();
  });

  it("returns over_cap when committed + 40_000 exceeds the cap", async () => {
    await db.update(aiCredentials).set({ monthlyTokenCap: 50_000 });
    await db.insert(runs).values({ siteId, type: "proposal", mode: "paid", status: "running", tokenBudget: 20_000, tokensUsed: 0, startedAt: new Date() });
    const { generate } = fakeGenerate([topic("A", "a")]);
    expect(await suggest(generate)).toEqual({ outcome: "over_cap", inserted: 0 });
    expect(generate).not.toHaveBeenCalled();
  });

  it("runs when committed + 40_000 is within the cap (its own run is not counted)", async () => {
    await db.update(aiCredentials).set({ monthlyTokenCap: 40_000 });
    const { generate } = fakeGenerate([topic("Cold brew ratio", "cold brew ratio")]);
    expect(await suggest(generate)).toEqual({ outcome: "ran", inserted: 1 });
  });

  it("returns budget_hit when the budget cannot cover the call", async () => {
    const { generate } = fakeGenerate([topic("A", "a")]);
    expect(await suggest(generate, { budget: new TokenBudget(100) })).toEqual({ outcome: "budget_hit", inserted: 0 });
    expect(generate).not.toHaveBeenCalled();
  });

  it("returns failed when the call fails", async () => {
    const generate = vi.fn(async () => {
      throw new Error("provider down");
    }) as unknown as Generate;
    expect(await suggest(generate)).toEqual({ outcome: "failed", inserted: 0 });
    expect(await db.select().from(articleTopics)).toHaveLength(0);
  });

  it("works with no pages and no GSC", async () => {
    const { generate, calls } = fakeGenerate([topic("Cold brew ratio", "cold brew ratio")]);
    const res = await suggest(generate);
    expect(res.outcome).toBe("ran");
    expect(calls[0].prompt).toContain(`${ORIGIN}/`);
    expect(calls[0].prompt).not.toContain("Search Console");
  });

  it("includes pages and Search Console queries in the prompt", async () => {
    await crawlRun("audit", [snap("/guide/", { title: "Cold Brew Guide", h1: ["How to Make Cold Brew"] })]);
    await db.insert(gscWindows).values({ siteId, window: "current", startDate: "2026-11-01", endDate: "2026-11-28", rows: [gscRow("nitro cold brew", 900, 14)] });
    const { generate, calls } = fakeGenerate([topic("Cold brew ratio", "cold brew ratio")]);
    await suggest(generate);
    expect(calls[0].prompt).toContain("Search Console");
    expect(calls[0].prompt).toContain("nitro cold brew");
    expect(calls[0].prompt).toContain("Cold Brew Guide");
  });
});

describe("suggestTopics batch size and existing-query order (final review)", () => {
  it("a batch over 25 is not discarded: at most the first 25 are inserted", async () => {
    const thirty = Array.from({ length: 30 }, (_, i) => topic(`Cold brew topic ${i}`, `cold brew question ${i}`));
    const res = await suggest(fakeGenerate(thirty).generate);
    expect(res).toEqual({ outcome: "ran", inserted: 25 });
    const rows = await db.select().from(articleTopics).where(eq(articleTopics.siteId, siteId));
    expect(rows).toHaveLength(25);
    expect(rows.map((r) => r.targetQuery)).not.toContain("cold brew question 25");
  });

  it("the prompt lists the 300 newest existing queries; dedupe still checks all of them", async () => {
    const base = Date.UTC(2026, 10, 1);
    await db.insert(articleTopics).values(
      Array.from({ length: 305 }, (_, i) => ({
        siteId, title: `T ${i}`, targetQuery: `existing query ${i}`, queryKey: `existing query ${i}`, intent: "informational" as const, source: "manual" as const,
        createdAt: new Date(base + i * 60_000),
      })),
    );
    const c = await buildTopicContext(db, siteId);
    expect(c.existingQueries[0]).toBe("existing query 304");
    expect(c.existingQueries).toHaveLength(305);
    // The model re-suggests the oldest one (not shown in the prompt) and one new topic.
    const { generate, calls } = fakeGenerate([topic("Old again", "existing query 0"), topic("Fresh", "brand new query")]);
    expect(await suggest(generate)).toEqual({ outcome: "ran", inserted: 1 });
    expect(calls[0].prompt).toContain("- existing query 304\n");
    expect(calls[0].prompt).toContain("- existing query 5\n");
    expect(calls[0].prompt).not.toContain("- existing query 4\n");
    expect(calls[0].prompt).not.toContain("- existing query 0\n");
  });
});

describe("buildTopicContext", () => {
  it("keeps GSC queries with best position > 10, top 50 by impressions", async () => {
    const rows: GscRow[] = [
      // Aggregated per query: summed impressions, best (min) position.
      gscRow("ranks well on one page", 1000, 5, `${ORIGIN}/a/`),
      gscRow("ranks well on one page", 1000, 30, `${ORIGIN}/b/`),
      gscRow("split query", 30, 15, `${ORIGIN}/a/`),
      gscRow("split query", 30, 12, `${ORIGIN}/b/`),
      gscRow("exactly ten", 5000, 10),
    ];
    for (let i = 0; i < 60; i++) rows.push(gscRow(`filler ${i}`, 100 + i, 20));
    await db.insert(gscWindows).values([
      { siteId, window: "current", startDate: "2026-11-01", endDate: "2026-11-28", rows },
      { siteId, window: "previous", startDate: "2026-10-01", endDate: "2026-10-28", rows: [gscRow("previous only", 99_999, 20)] },
    ]);
    const c = await buildTopicContext(db, siteId);
    expect(c.queries).toHaveLength(50);
    expect(c.queries[0]).toEqual({ query: "filler 59", impressions: 159, position: 20 });
    const names = c.queries.map((q) => q.query);
    expect(names).not.toContain("ranks well on one page");
    expect(names).not.toContain("exactly ten");
    expect(names).not.toContain("previous only");
    // 60 impressions ranks below every filler (100+), so the cap of 50 cuts it.
    expect(names).not.toContain("split query");
    for (let i = 1; i < c.queries.length; i++) expect(c.queries[i - 1].impressions).toBeGreaterThanOrEqual(c.queries[i].impressions);
  });

  it("aggregates a query's rows (sum impressions, min position)", async () => {
    await db.insert(gscWindows).values({
      siteId, window: "current", startDate: "2026-11-01", endDate: "2026-11-28",
      rows: [gscRow("split query", 30, 15, `${ORIGIN}/a/`), gscRow("split query", 30, 12, `${ORIGIN}/b/`)],
    });
    const c = await buildTopicContext(db, siteId);
    expect(c.queries).toEqual([{ query: "split query", impressions: 60, position: 12 }]);
  });

  it("takes pages from the latest succeeded audit or daily run with snapshots: 2xx only, at most 40", async () => {
    const old = new Date("2026-11-01T00:00:00Z");
    await crawlRun("audit", [snap("/old/", { title: "Old page" })], "succeeded", old);
    const many = Array.from({ length: 45 }, (_, i) => snap(`/p${i}/`, { title: `Page ${i}`, h1: [`Heading ${i}`, "second"] }));
    many.push(snap("/gone/", { status: 404, title: "Gone" }));
    await crawlRun("daily", many, "succeeded", new Date("2026-12-01T00:00:00Z"));
    await crawlRun("audit", [snap("/failed/", { title: "Failed run" })], "failed", new Date("2026-12-10T00:00:00Z"));
    await crawlRun("daily", [], "succeeded", new Date("2026-12-12T00:00:00Z"));
    await db.insert(articleTopics).values({ siteId, title: "T", targetQuery: "cold brew ratio", queryKey: "cold brew ratio", intent: "informational", source: "manual" });

    const c = await buildTopicContext(db, siteId);
    expect(c.siteUrl).toBe(`${ORIGIN}/`);
    expect(c.businessType).toBeNull();
    expect(c.pages).toHaveLength(40);
    expect(c.pages.every((p) => p.title?.startsWith("Page "))).toBe(true);
    expect(c.pages.find((p) => p.url === `${ORIGIN}/p0/`)).toEqual({ url: `${ORIGIN}/p0/`, title: "Page 0", h1: "Heading 0" });
    expect(c.existingQueries).toEqual(["cold brew ratio"]);
  });
});

describe("validateTopics", () => {
  it("drops a topic whose query key matches an existing query or a page title", () => {
    const out = validateTopics(
      [topic("A", "Existing Query"), topic("B", "Page Title"), topic("C", "new query", { intent: "navigational" })],
      ctx({ existingQueries: ["existing query!"], pages: [{ url: `${ORIGIN}/`, title: "Page title", h1: null }] }),
    );
    expect(out).toEqual([{ title: "C", targetQuery: "new query", queryKey: "new query", intent: "navigational", reason: "People search for this." }]);
  });
});

describe("cleanTopicFields", () => {
  it("lowercases the query, collapses whitespace and allows an empty reason", () => {
    expect(cleanTopicFields({ title: "  Cold  brew ratio ", targetQuery: "Cold Brew RATIO", reason: "" })).toEqual({
      ok: true,
      value: { title: "Cold brew ratio", targetQuery: "cold brew ratio", queryKey: queryKey("cold brew ratio"), reason: "" },
    });
  });

  it("rejects markup, empty fields and punctuation-only queries as invalid", () => {
    expect(cleanTopicFields({ title: "<b>Bold</b>", targetQuery: "q", reason: "" })).toEqual({ ok: false, reason: "invalid" });
    expect(cleanTopicFields({ title: "T", targetQuery: "q", reason: "a <script>x</script>" })).toEqual({ ok: false, reason: "invalid" });
    expect(cleanTopicFields({ title: " ", targetQuery: "q", reason: "" })).toEqual({ ok: false, reason: "invalid" });
    expect(cleanTopicFields({ title: "T", targetQuery: "", reason: "" })).toEqual({ ok: false, reason: "invalid" });
    expect(cleanTopicFields({ title: "T", targetQuery: "?!", reason: "" })).toEqual({ ok: false, reason: "invalid" });
  });

  it("rejects fields over the limits as too_long", () => {
    expect(cleanTopicFields({ title: "x".repeat(121), targetQuery: "q", reason: "" })).toEqual({ ok: false, reason: "too_long" });
    expect(cleanTopicFields({ title: "T", targetQuery: "q".repeat(101), reason: "" })).toEqual({ ok: false, reason: "too_long" });
    expect(cleanTopicFields({ title: "T", targetQuery: "q", reason: "r".repeat(301) })).toEqual({ ok: false, reason: "too_long" });
    expect(cleanTopicFields({ title: "x".repeat(120), targetQuery: "q".repeat(100), reason: "r".repeat(300) }).ok).toBe(true);
  });
});
