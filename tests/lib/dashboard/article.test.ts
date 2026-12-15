import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { articleTopics, articles, connections, interviewMessages, runSteps, runs, sites, siteWritingProfiles } from "@/lib/db/schema";
import type { Connector } from "@/lib/connectors/types";
import { articleCategories, buildArticleView, CATEGORIES_TIMEOUT_MS, voiceWait } from "@/lib/dashboard/article";
import { createTestDb } from "../../helpers/db";

let db: Db;
let siteId: string;
let otherSiteId: string;

async function makeArticle(over: Partial<typeof articles.$inferInsert> = {}): Promise<string> {
  const n = Math.random().toString(36).slice(2);
  const [t] = await db
    .insert(articleTopics)
    .values({ siteId, title: `Plush care ${n}`, targetQuery: `q ${n}`, queryKey: `q ${n}`, intent: "commercial", source: "ai", status: "accepted" })
    .returning({ id: articleTopics.id });
  const [a] = await db.insert(articles).values({ siteId, topicId: t.id, status: "interviewing", ...over }).returning({ id: articles.id });
  return a.id;
}

const at = (msAgo: number) => new Date(Date.now() - msAgo);

beforeEach(async () => {
  db = await createTestDb();
  const [s, o] = await db
    .insert(sites)
    .values([
      { accountId: "acct", url: "https://example.com", domain: "example.com" },
      { accountId: "other", url: "https://other.example", domain: "other.example" },
    ])
    .returning();
  siteId = s.id;
  otherSiteId = o.id;
});

describe("buildArticleView", () => {
  it("is null for another site's article or a malformed id", async () => {
    const id = await makeArticle();
    expect(await buildArticleView(db, otherSiteId, id)).toBeNull();
    expect(await buildArticleView(db, siteId, "nope")).toBeNull();
  });

  it("an interview: topic, transcript in order, ready-to-write, a pending reply, the voice state", async () => {
    const id = await makeArticle({ readyToWriteAt: at(5000) });
    await db.insert(interviewMessages).values([
      { articleId: id, role: "owner", content: "We repair plush.", createdAt: at(1000) },
      { articleId: id, role: "assistant", content: "What do you do?", createdAt: at(2000) },
    ]);
    const v = await buildArticleView(db, siteId, id);
    expect(v).toMatchObject({ status: "interviewing", readyToWrite: true, needsReply: true, voiceBuilt: false, progress: null, platform: "manual" });
    expect(v!.topic).toEqual({ title: expect.stringMatching(/^Plush care/), intent: "commercial" });
    expect(v!.messages.map((m) => [m.role, m.content])).toEqual([
      ["assistant", "What do you do?"],
      ["owner", "We repair plush."],
    ]);
    await db.insert(siteWritingProfiles).values({ siteId, voiceBuiltAt: new Date() });
    expect((await buildArticleView(db, siteId, id))!.voiceBuilt).toBe(true);
  });

  it("writing: progress from the current run's steps; voice and profile rows only when they ran", async () => {
    const id = await makeArticle({ status: "queued" });
    const queued = await buildArticleView(db, siteId, id);
    expect(queued!.progress).toEqual([
      { key: "brief", label: "Planning", done: false },
      { key: "draft", label: "Writing", done: false },
      { key: "article_humanize", label: "Making it sound like you", done: false },
      { key: "self_review", label: "Checking", done: false },
      { key: "seo_pass", label: "Final touches", done: false },
    ]);

    const [run] = await db.insert(runs).values({ siteId, articleId: id, type: "article", mode: "paid", status: "running", tokenBudget: 1 }).returning();
    await db.insert(runSteps).values([
      { runId: run.id, name: "profile_update", status: "ok" },
      { runId: run.id, name: "brief", status: "ok" },
    ]);
    await db.update(articles).set({ status: "writing", runId: run.id });
    const writing = await buildArticleView(db, siteId, id);
    expect(writing!.progress!.map((p) => [p.key, p.label, p.done])).toEqual([
      ["profile_update", "Updating your story file", true],
      ["brief", "Planning", true],
      ["draft", "Writing", false],
      ["article_humanize", "Making it sound like you", false],
      ["self_review", "Checking", false],
      ["seo_pass", "Final touches", false],
    ]);
  });

  it("ready: sanitized html, parsed brief and checklist; a connected WordPress site", async () => {
    const id = await makeArticle({
      status: "ready",
      title: "T",
      metaDescription: "M",
      slug: "s-lug",
      html: '<p onclick="x">Hi<script>bad()</script></p>',
      brief: { angle: "A", summaryPoint: "S", outline: [], useFromOwner: [], internalLinks: [] },
      checklist: [{ item: "Answer-first summary", pass: true, note: "" }, { junk: true }],
    });
    await db.insert(connections).values({ siteId, platform: "wordpress", status: "active", wpUrl: "https://example.com", wpUser: "u", secretEnc: "x", capabilities: [] });
    const v = await buildArticleView(db, siteId, id);
    expect(v).toMatchObject({ html: "<p>Hi</p>", platform: "wordpress", brief: { angle: "A" }, checklist: null });
    await db.update(articles).set({ checklist: [{ item: "Answer-first summary", pass: true, note: "" }] });
    expect((await buildArticleView(db, siteId, id))!.checklist).toEqual([{ item: "Answer-first summary", pass: true, note: "" }]);
  });
});

describe("voiceWait", () => {
  it("no wait once the voice is built", async () => {
    const id = await makeArticle();
    await db.insert(siteWritingProfiles).values({ siteId, voiceBuiltAt: new Date() });
    expect(await voiceWait(db, siteId, id)).toEqual({ wait: false });
  });

  it("no voice and no run: wait, and start one keyed on the site", async () => {
    const id = await makeArticle();
    expect(await voiceWait(db, siteId, id)).toEqual({ wait: true, start: `build-voice:${siteId}:none` });
  });

  it("a voice run queued or running: wait without starting another", async () => {
    const id = await makeArticle();
    await db.insert(runs).values({ siteId, type: "voice", mode: "paid", status: "running", tokenBudget: 1, startedAt: new Date() });
    expect(await voiceWait(db, siteId, id)).toEqual({ wait: true, start: null });
  });

  it("a voice run that ended after this interview began: go ahead without a voice", async () => {
    const id = await makeArticle({ createdAt: at(60_000) });
    await db.insert(runs).values({ siteId, type: "voice", mode: "paid", status: "failed", tokenBudget: 1, startedAt: at(30_000), finishedAt: at(10_000) });
    expect(await voiceWait(db, siteId, id)).toEqual({ wait: false });
  });

  it("a voice run that ended before this interview: one more try, keyed on that run", async () => {
    const [old] = await db
      .insert(runs)
      .values({ siteId, type: "voice", mode: "paid", status: "failed", tokenBudget: 1, startedAt: at(120_000), finishedAt: at(100_000) })
      .returning();
    const id = await makeArticle({ createdAt: at(60_000) });
    expect(await voiceWait(db, siteId, id)).toEqual({ wait: true, start: `build-voice:${siteId}:${old.id}` });
  });

  it("published: a post link that isn't http(s) reads as none; onWordPress follows the post id", async () => {
    const id = await makeArticle({ status: "published", wpPostId: 40, wpPostUrl: "javascript:alert(1)", categoryId: 4 });
    expect(await buildArticleView(db, siteId, id)).toMatchObject({ wpPostUrl: null, onWordPress: true, categoryId: 4 });
    await db.update(articles).set({ wpPostId: null, wpPostUrl: "https://example.com/p/" });
    expect(await buildArticleView(db, siteId, id)).toMatchObject({ wpPostUrl: "https://example.com/p/", onWordPress: false });
  });
});

describe("articleCategories", () => {
  it("lists WordPress's categories; none for a manual site or when WordPress can't say", async () => {
    const wordpress = (categoryOptions: () => Promise<{ id: number; name: string }[]>) =>
      async () => ({ platform: "wordpress", categoryOptions }) as unknown as Connector;
    const list = [{ id: 1, name: "Uncategorized" }];
    expect(await articleCategories(db, siteId, wordpress(async () => list))).toEqual(list);
    expect(await articleCategories(db, siteId, wordpress(async () => { throw new Error("down"); }))).toBeNull();
    expect(await articleCategories(db, siteId, async () => ({ platform: "manual" }) as unknown as Connector)).toBeNull();
  });

  it("gives up after its timeout so a slow WordPress never holds the picker", async () => {
    vi.useFakeTimers();
    try {
      const slow = async () => ({ platform: "wordpress", categoryOptions: () => new Promise(() => {}) }) as unknown as Connector;
      const result = articleCategories(db, siteId, slow);
      await vi.advanceTimersByTimeAsync(CATEGORIES_TIMEOUT_MS);
      expect(await result).toBeNull();
      expect(CATEGORIES_TIMEOUT_MS).toBe(5_000);
    } finally {
      vi.useRealTimers();
    }
  });
});
