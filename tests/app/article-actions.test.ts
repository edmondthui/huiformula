import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { aiCredentials, articleCapUses, articleTopics, articles, connections, interviewMessages, runSteps, runs, shopifyInstallations, sites, siteWritingProfiles } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; email: string; emailVerified: boolean } | null,
}));
const trigger = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  notFound: () => { throw new Error("NOT_FOUND"); },
}));
vi.mock("@trigger.dev/sdk", () => ({
  idempotencyKeys: { create: async (k: string) => `key(${k})` },
  tasks: { trigger },
}));

import { writeArticleAction } from "@/app/(app)/sites/[siteId]/articles/actions";
import {
  approve,
  discard,
  markPublished,
  markUnpublished,
  reject,
  retry,
  retryMeta,
  rewrite,
  saveEdits,
  unpublish,
  writeNow,
} from "@/app/(app)/sites/[siteId]/articles/[articleId]/actions";
import { PUBLISH_COPY } from "@/lib/articles/copy";
import { PARTIAL_PUBLISH_COPY } from "@/lib/articles/types";

let db: Db;
let siteId: string;
let otherSiteId: string;

const article = async (id: string) => (await db.select().from(articles).where(eq(articles.id, id)))[0];
const page = (id: string, q?: string) => `REDIRECT:/sites/${siteId}/articles/${id}${q ? `?q=${q}` : ""}`;
const tab = (q: string) => `REDIRECT:/sites/${siteId}/articles?q=${q}`;

async function makeTopic(over: Partial<typeof articleTopics.$inferInsert> = {}): Promise<string> {
  const n = Math.random().toString(36).slice(2);
  const [row] = await db
    .insert(articleTopics)
    .values({ siteId, title: `Plush care ${n}`, targetQuery: `plush care ${n}`, queryKey: `plush care ${n}`, intent: "informational", source: "ai", status: "accepted", ...over })
    .returning({ id: articleTopics.id });
  return row.id;
}

async function makeArticle(over: Partial<typeof articles.$inferInsert> = {}): Promise<string> {
  const topicId = await makeTopic({ siteId: over.siteId ?? siteId });
  const [row] = await db.insert(articles).values({ siteId, topicId, status: "interviewing", ...over }).returning({ id: articles.id });
  return row.id;
}

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

beforeEach(async () => {
  process.env.HUI_BETA_EMAILS = "beta@example.com";
  trigger.mockReset();
  trigger.mockResolvedValue({ id: "run_1" });
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "beta@example.com", emailVerified: true };
  const [s, o] = await db
    .insert(sites)
    .values([
      { accountId: "acct", url: "https://example.com", domain: "example.com" },
      { accountId: "intruder", url: "https://other.example", domain: "other.example" },
    ])
    .returning();
  siteId = s.id;
  otherSiteId = o.id;
  await db.insert(aiCredentials).values({
    accountId: "acct", provider: "anthropic", model: "claude-sonnet-4-5", keyEnc: "enc", keyLast4: "1234", validatedAt: new Date(),
  });
});

describe("writeArticleAction", () => {
  it("writeArticleAction with interviews off enqueues write-article and redirects", async () => {
    await db.update(sites).set({ interviewsEnabled: false }).where(eq(sites.id, siteId));
    const topicId = await makeTopic();
    const err = (await writeArticleAction(siteId, topicId).catch((e: Error) => e)) as Error;
    const [row] = await db.select().from(articles).where(eq(articles.topicId, topicId));
    expect(row).toMatchObject({ status: "queued", interviewSkipped: true });
    expect(err.message).toBe(page(row.id));
    expect(trigger).toHaveBeenCalledTimes(1);
    expect(trigger).toHaveBeenCalledWith("write-article", { articleId: row.id }, expect.objectContaining({ idempotencyKeyTTL: "1h" }));
  });

  it("with interviews on and no voice yet, starts the interview and learns the voice", async () => {
    const topicId = await makeTopic();
    const err = (await writeArticleAction(siteId, topicId).catch((e: Error) => e)) as Error;
    const [row] = await db.select().from(articles).where(eq(articles.topicId, topicId));
    expect(row.status).toBe("interviewing");
    expect(err.message).toBe(page(row.id));
    expect(trigger).toHaveBeenCalledTimes(1);
    expect(trigger).toHaveBeenCalledWith("build-voice", { siteId }, { idempotencyKey: `key(build-voice:${siteId}:none)`, idempotencyKeyTTL: "1h" });
  });

  it("with the voice already built, starts the interview without a voice run", async () => {
    await db.insert(siteWritingProfiles).values({ siteId, voiceBuiltAt: new Date() });
    const topicId = await makeTopic();
    await expect(writeArticleAction(siteId, topicId)).rejects.toThrow(/REDIRECT:\/sites\/.+\/articles\/[0-9a-f-]+$/);
    expect(trigger).not.toHaveBeenCalled();
  });

  it("cap refusal redirects with q=article_cap", async () => {
    // Beta accounts get the agency plan: 30 articles per site per month.
    for (let i = 0; i < 30; i++) {
      const id = await makeArticle({ status: "ready", countsTowardCapAt: new Date() });
      await db.insert(articleCapUses).values({ siteId, articleId: id, countedAt: new Date() });
    }
    const topicId = await makeTopic();
    await expect(writeArticleAction(siteId, topicId)).rejects.toThrow(tab("article_cap"));
    expect(await db.select().from(articles).where(eq(articles.topicId, topicId))).toHaveLength(0);
    expect(trigger).not.toHaveBeenCalled();
  });

  it("an existing article opens it; a topic that isn't accepted goes back", async () => {
    const id = await makeArticle();
    const [{ topicId }] = await db.select({ topicId: articles.topicId }).from(articles).where(eq(articles.id, id));
    await expect(writeArticleAction(siteId, topicId)).rejects.toThrow(page(id));
    const suggested = await makeTopic({ status: "suggested" });
    await expect(writeArticleAction(siteId, suggested)).rejects.toThrow(tab("not_accepted"));
  });

  it("a paused site starts no article", async () => {
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    const topicId = await makeTopic();
    await expect(writeArticleAction(siteId, topicId)).rejects.toThrow(tab("paused"));
    expect(await db.select().from(articles)).toHaveLength(0);
  });

  it("a failed hand-off fails the article so it can be tried again", async () => {
    await db.update(sites).set({ interviewsEnabled: false }).where(eq(sites.id, siteId));
    trigger.mockRejectedValueOnce(new Error("down"));
    const topicId = await makeTopic();
    await expect(writeArticleAction(siteId, topicId)).rejects.toThrow(/REDIRECT:/);
    const [row] = await db.select().from(articles).where(eq(articles.topicId, topicId));
    expect(row.status).toBe("failed");
  });
});

describe("owner checks", () => {
  it("a non-owner gets notFound", async () => {
    const theirTopic = await makeTopic({ siteId: otherSiteId });
    await expect(writeArticleAction(otherSiteId, theirTopic)).rejects.toThrow("NOT_FOUND");
    await expect(writeArticleAction(siteId, theirTopic)).rejects.toThrow("NOT_FOUND");
    const [theirs] = await db.insert(articles).values({ siteId: otherSiteId, topicId: theirTopic, status: "interviewing" }).returning({ id: articles.id });
    await expect(writeNow(otherSiteId, theirs.id)).rejects.toThrow("NOT_FOUND");
    // My site with their article, or a malformed id.
    await expect(writeNow(siteId, theirs.id)).rejects.toThrow("NOT_FOUND");
    await expect(discard(siteId, theirs.id)).rejects.toThrow("NOT_FOUND");
    await expect(saveEdits(siteId, "not-a-uuid", form({}))).rejects.toThrow("NOT_FOUND");
    expect((await article(theirs.id)).status).toBe("interviewing");
    expect(trigger).not.toHaveBeenCalled();
  });

  it("an owner without paid access goes back to the locked tab", async () => {
    const id = await makeArticle();
    state.user = { id: "acct", email: "other@example.com", emailVerified: true };
    await expect(writeNow(siteId, id)).rejects.toThrow(`REDIRECT:/sites/${siteId}/articles`);
    state.user = null;
    await expect(writeNow(siteId, id)).rejects.toThrow("REDIRECT:/sign-in");
    expect((await article(id)).status).toBe("interviewing");
  });
});

describe("writeNow", () => {
  it("queues the interview and enqueues write-article", async () => {
    const id = await makeArticle();
    await db.insert(interviewMessages).values([
      { articleId: id, role: "assistant", content: "What do you do?", createdAt: new Date(Date.now() - 2000) },
      { articleId: id, role: "owner", content: "We repair plush.", createdAt: new Date(Date.now() - 1000) },
    ]);
    await expect(writeNow(siteId, id)).rejects.toThrow(page(id, "writing"));
    expect(await article(id)).toMatchObject({ status: "queued", interviewSkipped: false });
    expect(trigger).toHaveBeenCalledWith("write-article", { articleId: id }, expect.objectContaining({ idempotencyKeyTTL: "1h" }));
  });

  it("before any answer, the article is written without an interview", async () => {
    const id = await makeArticle();
    await expect(writeNow(siteId, id)).rejects.toThrow(page(id, "writing"));
    expect(await article(id)).toMatchObject({ status: "queued", interviewSkipped: true });
  });

  it("refuses while a reply is streaming, so the writer never misses the last answer", async () => {
    const id = await makeArticle();
    await db.insert(runs).values({ siteId, articleId: id, type: "interview", mode: "paid", status: "running", tokenBudget: 100, startedAt: new Date() });
    await expect(writeNow(siteId, id)).rejects.toThrow(page(id, "reply_running"));
    expect((await article(id)).status).toBe("interviewing");
    expect(trigger).not.toHaveBeenCalled();
  });

  it("an article past its interview just reopens", async () => {
    const id = await makeArticle({ status: "writing" });
    await expect(writeNow(siteId, id)).rejects.toThrow(page(id));
    expect(trigger).not.toHaveBeenCalled();
  });

  it("refuses on a paused site", async () => {
    const id = await makeArticle();
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    await expect(writeNow(siteId, id)).rejects.toThrow(page(id, "paused"));
    expect((await article(id)).status).toBe("interviewing");
  });

  it("a failed hand-off fails the article with Try again", async () => {
    trigger.mockRejectedValueOnce(new Error("down"));
    const id = await makeArticle();
    await expect(writeNow(siteId, id)).rejects.toThrow(page(id, "not_started"));
    expect((await article(id)).status).toBe("failed");
  });
});

describe("saveEdits", () => {
  it("saveEdits sanitizes html and refuses outside ready", async () => {
    const id = await makeArticle({ status: "ready", title: "Old", metaDescription: "Old meta", slug: "old-slug", html: "<p>Old</p>" });
    const fields = {
      title: "New <b>title</b>",
      metaDescription: "A new\nmeta",
      slug: "New Slug!",
      html: '<p onclick="x()">Hi <script>alert(1)</script><a href="javascript:alert(1)">bad</a> <a href="/ok">ok</a></p>',
    };
    await expect(saveEdits(siteId, id, form(fields))).rejects.toThrow(page(id, "saved"));
    expect(await article(id)).toMatchObject({
      title: "New title",
      metaDescription: "A new meta",
      slug: "new-slug",
      html: '<p>Hi bad <a href="/ok">ok</a></p>',
    });

    for (const status of ["interviewing", "queued", "writing", "publishing", "published", "failed"] as const) {
      const other = await makeArticle({ status, title: "Keep", html: "<p>Keep</p>" });
      await expect(saveEdits(siteId, other, form(fields))).rejects.toThrow(page(other, "not_editable"));
      expect(await article(other)).toMatchObject({ title: "Keep", html: "<p>Keep</p>" });
    }
  });

  it("refuses an empty title, a bad slug or an over-long meta", async () => {
    const id = await makeArticle({ status: "ready", title: "Old", metaDescription: "Old meta", slug: "old-slug", html: "<p>Old</p>" });
    const ok = { title: "T", metaDescription: "M", slug: "good-slug", html: "<p>Body</p>" };
    for (const bad of [{ title: "" }, { slug: "!!" }, { metaDescription: "m".repeat(156) }, { title: "t".repeat(61) }, { html: "<script>x</script>" }]) {
      await expect(saveEdits(siteId, id, form({ ...ok, ...bad }))).rejects.toThrow(page(id, "invalid_edit"));
    }
    expect((await article(id)).title).toBe("Old");
  });
});

describe("discard, reject, retry, rewrite", () => {
  it("discard deletes an interview and frees the topic", async () => {
    const id = await makeArticle();
    await db.insert(interviewMessages).values({ articleId: id, role: "assistant", content: "Hi" });
    await expect(discard(siteId, id)).rejects.toThrow(tab("article_discarded"));
    expect(await article(id)).toBeUndefined();
    const ready = await makeArticle({ status: "ready" });
    await expect(discard(siteId, ready)).rejects.toThrow(page(ready, "not_discardable"));
  });

  it("reject: write again later frees the topic; reject topic too rejects it", async () => {
    const later = await makeArticle({ status: "ready" });
    const [{ topicId: t1 }] = await db.select({ topicId: articles.topicId }).from(articles).where(eq(articles.id, later));
    await expect(reject(siteId, later, "write_again_later")).rejects.toThrow(tab("article_rejected"));
    expect(await article(later)).toBeUndefined();
    expect((await db.select().from(articleTopics).where(eq(articleTopics.id, t1)))[0].status).toBe("accepted");

    const too = await makeArticle({ status: "failed" });
    const [{ topicId: t2 }] = await db.select({ topicId: articles.topicId }).from(articles).where(eq(articles.id, too));
    await expect(reject(siteId, too, "reject_topic")).rejects.toThrow(tab("article_rejected"));
    expect((await db.select().from(articleTopics).where(eq(articleTopics.id, t2)))[0].status).toBe("rejected");

    const bad = await makeArticle({ status: "ready" });
    await expect(reject(siteId, bad, "everything" as never)).rejects.toThrow("NOT_FOUND");
    expect(await article(bad)).toBeDefined();
  });

  it("reject takes a stuck queued article, and refuses one whose writing run is under way", async () => {
    const stuck = await makeArticle({ status: "queued" });
    await expect(reject(siteId, stuck, "write_again_later")).rejects.toThrow(tab("article_rejected"));
    expect(await article(stuck)).toBeUndefined();

    const busy = await makeArticle({ status: "queued" });
    await db.insert(runs).values({ siteId, articleId: busy, type: "article", mode: "paid", status: "running", tokenBudget: 1 });
    await expect(reject(siteId, busy, "write_again_later")).rejects.toThrow(page(busy, "not_rejectable"));
    expect(await article(busy)).toBeDefined();
  });

  it("retry re-queues a failed article and enqueues write-article", async () => {
    const id = await makeArticle({ status: "failed", error: "x" });
    await expect(retry(siteId, id)).rejects.toThrow(page(id, "writing"));
    expect(await article(id)).toMatchObject({ status: "queued", error: null });
    expect(trigger).toHaveBeenCalledWith("write-article", { articleId: id }, expect.anything());
  });

  it("retry after the story was already updated writes as a rewrite", async () => {
    const id = await makeArticle({ status: "failed" });
    const [run] = await db.insert(runs).values({ siteId, articleId: id, type: "article", mode: "paid", status: "failed", tokenBudget: 1 }).returning();
    await db.insert(runSteps).values({ runId: run.id, name: "profile_update", status: "ok" });
    await expect(retry(siteId, id)).rejects.toThrow(page(id, "writing"));
    expect(trigger).toHaveBeenCalledWith("write-article", { articleId: id, rewrite: true }, expect.anything());
  });

  it("rewrite re-queues a ready article as a rewrite", async () => {
    const id = await makeArticle({ status: "ready", html: "<p>x</p>", countsTowardCapAt: new Date() });
    await expect(rewrite(siteId, id)).rejects.toThrow(page(id, "writing"));
    expect((await article(id)).status).toBe("queued");
    expect(trigger).toHaveBeenCalledWith("write-article", { articleId: id, rewrite: true }, expect.anything());
    // Only from ready.
    await expect(rewrite(siteId, id)).rejects.toThrow(page(id, "not_rewritable"));
  });
});

describe("saveEdits category", () => {
  it("stores the chosen category, or none for WordPress's default", async () => {
    const id = await makeArticle({ status: "ready", title: "T", metaDescription: "M", slug: "s", html: "<p>B</p>" });
    const fields = { title: "T", metaDescription: "M", slug: "wash-a-plush", html: "<p>B</p>" };
    await expect(saveEdits(siteId, id, form({ ...fields, categoryId: "4" }))).rejects.toThrow(page(id, "saved"));
    expect((await article(id)).categoryId).toBe(4);
    await expect(saveEdits(siteId, id, form({ ...fields, categoryId: "" }))).rejects.toThrow(page(id, "saved"));
    expect((await article(id)).categoryId).toBeNull();
    // Past a safe integer (2^53 + 1), or longer than any id: refused.
    for (const bad of ["0", "-3", "1.5", "abc", "9007199254740993", "12345678901234567"]) {
      await expect(saveEdits(siteId, id, form({ ...fields, categoryId: bad }))).rejects.toThrow(page(id, "invalid_edit"));
    }
  });

  it("stores a Shopify blog id of 12 digits", async () => {
    const id = await makeArticle({ status: "ready", title: "T", metaDescription: "M", slug: "s", html: "<p>B</p>" });
    const fields = { title: "T", metaDescription: "M", slug: "wash-a-plush", html: "<p>B</p>" };
    await expect(saveEdits(siteId, id, form({ ...fields, categoryId: "109876543210" }))).rejects.toThrow(page(id, "saved"));
    expect((await article(id)).categoryId).toBe(109_876_543_210);
    await expect(saveEdits(siteId, id, form({ ...fields, categoryId: "98765432101" }))).rejects.toThrow(page(id, "saved"));
    expect((await article(id)).categoryId).toBe(98_765_432_101);
  });
});

describe("publishing actions", () => {
  const WRITTEN = { title: "T", metaDescription: "M", slug: "s", html: "<p>B</p>" };
  const connect = (status: "active" | "error" = "active") =>
    db.insert(connections).values({ siteId, platform: "wordpress", status, wpUrl: "https://example.com", wpUser: "u", secretEnc: "x", capabilities: [] });

  it("approve moves ready to publishing, then enqueues publish-article", async () => {
    await connect();
    const id = await makeArticle({ status: "ready", ...WRITTEN, error: "old error" });
    trigger.mockImplementation(async () => {
      // R5: the article is already publishing when the task is handed off.
      expect((await article(id)).status).toBe("publishing");
      return { id: "run_1" };
    });
    await expect(approve(siteId, id)).rejects.toThrow(page(id, "publishing"));
    expect(await article(id)).toMatchObject({ status: "publishing", error: null });
    expect(trigger).toHaveBeenCalledWith(
      "publish-article",
      { articleId: id, action: "publish" },
      expect.objectContaining({ idempotencyKeyTTL: "1h", concurrencyKey: siteId }),
    );
  });

  it("approve refuses outside ready, and without a working WordPress connection", async () => {
    const id = await makeArticle({ status: "ready", ...WRITTEN });
    await expect(approve(siteId, id)).rejects.toThrow(page(id, "not_connected"));
    await connect("error");
    await expect(approve(siteId, id)).rejects.toThrow(page(id, "not_connected"));
    await db.update(connections).set({ status: "active" }).where(eq(connections.siteId, siteId));
    const writing = await makeArticle({ status: "writing" });
    await expect(approve(siteId, writing)).rejects.toThrow(page(writing, "not_approvable"));
    expect(trigger).not.toHaveBeenCalled();
    expect((await article(id)).status).toBe("ready");
  });

  it("approve works on a paused site (a decision on an existing article)", async () => {
    await connect();
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    const id = await makeArticle({ status: "ready", ...WRITTEN });
    await expect(approve(siteId, id)).rejects.toThrow(page(id, "publishing"));
  });

  it("a failed hand-off gives the article back as ready", async () => {
    await connect();
    trigger.mockRejectedValue(new Error("down"));
    const id = await makeArticle({ status: "ready", ...WRITTEN });
    await expect(approve(siteId, id)).rejects.toThrow(page(id, "not_started"));
    expect(await article(id)).toMatchObject({ status: "ready", error: PUBLISH_COPY.failed });
  });

  it("unpublish keeps the article published and enqueues the task once per state", async () => {
    await connect();
    const id = await makeArticle({ status: "published", ...WRITTEN, wpPostId: 40, wpPostUrl: "https://example.com/s/" });
    await expect(unpublish(siteId, id)).rejects.toThrow(page(id, "unpublishing"));
    await expect(unpublish(siteId, id)).rejects.toThrow(page(id, "unpublishing"));
    expect((await article(id)).status).toBe("published");
    expect(trigger).toHaveBeenCalledTimes(2);
    const [first, second] = trigger.mock.calls;
    expect(first[1]).toEqual({ articleId: id, action: "unpublish" });
    expect(first[2].idempotencyKey).toBe(second[2].idempotencyKey);
  });

  it("unpublish refuses an article without a WordPress post", async () => {
    const id = await makeArticle({ status: "published", ...WRITTEN });
    await expect(unpublish(siteId, id)).rejects.toThrow(page(id, "not_unpublishable"));
    expect(trigger).not.toHaveBeenCalled();
  });

  it("retryMeta only after a partial publish", async () => {
    const partial = await makeArticle({ status: "published", ...WRITTEN, wpPostId: 40, publishNote: PARTIAL_PUBLISH_COPY });
    await expect(retryMeta(siteId, partial)).rejects.toThrow(page(partial, "retrying_meta"));
    expect(trigger).toHaveBeenCalledWith("publish-article", { articleId: partial, action: "retry_meta" }, expect.anything());
    const full = await makeArticle({ status: "published", ...WRITTEN, wpPostId: 41 });
    await expect(retryMeta(siteId, full)).rejects.toThrow(page(full, "not_partial"));
  });

  it("mark as published and unpublished for sites HUI can't publish to", async () => {
    const id = await makeArticle({ status: "ready", ...WRITTEN });
    await expect(markPublished(siteId, id)).rejects.toThrow(page(id, "marked_published"));
    expect((await article(id)).status).toBe("published");
    await expect(markPublished(siteId, id)).rejects.toThrow(page(id, "not_markable"));
    await expect(markUnpublished(siteId, id)).rejects.toThrow(page(id, "marked_unpublished"));
    expect((await article(id)).status).toBe("ready");
    expect(trigger).not.toHaveBeenCalled();
  });

  it("mark as published is refused while WordPress is connected (Approve publishes there)", async () => {
    await connect();
    const id = await makeArticle({ status: "ready", ...WRITTEN });
    await expect(markPublished(siteId, id)).rejects.toThrow(page(id, "not_markable"));
    expect((await article(id)).status).toBe("ready");
  });

  it("unpublish works for a Shopify store without a plan; approve and Retry meta don't", async () => {
    state.user = { id: "acct", email: "merchant@example.com", emailVerified: true };
    await db.insert(shopifyInstallations).values({ shopDomain: "hui-dev-test.myshopify.com", appId: "id", status: "active", installedAt: new Date(), billingStatus: "none" });
    await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    const id = await makeArticle({ status: "published", ...WRITTEN, wpPostId: 40, wpPostUrl: "https://example.com/blogs/news/s", publishNote: PARTIAL_PUBLISH_COPY });
    await expect(unpublish(siteId, id)).rejects.toThrow(page(id, "unpublishing"));
    expect(trigger).toHaveBeenCalledWith("publish-article", { articleId: id, action: "unpublish" }, expect.anything());
    trigger.mockClear();
    await expect(retryMeta(siteId, id)).rejects.toThrow(`REDIRECT:/sites/${siteId}/articles`);
    const ready = await makeArticle({ status: "ready", ...WRITTEN });
    await expect(approve(siteId, ready)).rejects.toThrow(`REDIRECT:/sites/${siteId}/articles`);
    expect(trigger).not.toHaveBeenCalled();
  });

  it("checks the owner on every publishing action", async () => {
    const id = await makeArticle({ status: "ready", ...WRITTEN });
    state.user = { id: "intruder", email: "beta@example.com", emailVerified: true };
    for (const action of [approve, unpublish, retryMeta, markPublished, markUnpublished]) {
      await expect(action(siteId, id)).rejects.toThrow("NOT_FOUND");
    }
    expect((await article(id)).status).toBe("ready");
  });
});
