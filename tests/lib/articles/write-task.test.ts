import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { articleCapUses, articleTopics, articles, runs, sites, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

const h = vi.hoisted(() => ({
  db: null as unknown as Db,
  write: vi.fn(),
  trigger: vi.fn(),
  Abort: class AbortTaskRunError extends Error {},
}));
vi.mock("@trigger.dev/sdk", () => ({
  task: (cfg: unknown) => cfg,
  AbortTaskRunError: h.Abort,
  idempotencyKeys: { create: async (key: string) => `idem:${key}` },
  tasks: { trigger: h.trigger },
}));
vi.mock("@/lib/db/client", () => ({
  get db() {
    return h.db;
  },
}));
vi.mock("@/lib/articles/write", () => ({ writeArticle: h.write }));

import { ARTICLE_RUN_COPY } from "@/lib/articles/copy";
import { enqueueWriteArticle } from "@/lib/articles/enqueue";
import { ARTICLE_FAILED_COPY, ARTICLE_TOKEN_BUDGET } from "@/lib/articles/types";
import { articlesCountedThisMonth } from "@/lib/articles/items";
import { writeArticleTask } from "@/trigger/write-article";

type Cfg = {
  id: string;
  maxDuration: number;
  queue: { name: string; concurrencyLimit: number };
  retry: { maxAttempts: number };
  run: (p: unknown, ctx: { ctx: { run: { id: string }; attempt: { number: number } } }) => Promise<unknown>;
  onFailure: (a: { payload: unknown; ctx: { run: { id: string } } }) => Promise<void>;
};
const cfg = writeArticleTask as unknown as Cfg;
const ctx = (id: string, attempt = 1) => ({ ctx: { run: { id }, attempt: { number: attempt } } });
let siteId: string;
let n = 0;

async function addArticle(status: "queued" | "interviewing" = "queued", extra: Partial<typeof articles.$inferInsert> = {}) {
  n++;
  const [t] = await h.db
    .insert(articleTopics)
    .values({ siteId, title: `T${n}`, targetQuery: `q${n}`, queryKey: `q${n}`, intent: "informational", source: "manual", status: "accepted" })
    .returning();
  const [a] = await h.db.insert(articles).values({ siteId, topicId: t.id, status, ...extra }).returning();
  return a.id;
}
const article = async (id: string) => (await h.db.select().from(articles).where(eq(articles.id, id)))[0];
const articleRuns = () => h.db.select().from(runs).where(eq(runs.type, "article"));

const READY = {
  status: "ready",
  title: "Wash a plush",
  metaDescription: "How to wash a plush.",
  slug: "wash-a-plush",
  html: "<p>Body</p>",
  brief: { angle: "a", summaryPoint: "s", outline: [], useFromOwner: [], internalLinks: [] },
  checklist: [{ item: "x", pass: true, note: "" }],
};

beforeEach(async () => {
  process.env.HUI_BETA_EMAILS = "owner@shop.example";
  h.db = await createTestDb();
  h.write.mockReset();
  h.trigger.mockReset();
  await h.db.insert(user).values({ id: "acct", name: "Owner", email: "owner@shop.example", emailVerified: true });
  const [s] = await h.db.insert(sites).values({ accountId: "acct", url: "https://shop.example/", domain: "shop.example" }).returning();
  siteId = s.id;
});

describe("write-article task", () => {
  it("has its id, queue and retry", () => {
    expect(cfg).toMatchObject({ id: "write-article", queue: { name: "write-article" } });
    expect(cfg.retry.maxAttempts).toBe(2);
  });

  it("a ready outcome stores the article and counts it toward the cap", async () => {
    const id = await addArticle();
    h.write.mockResolvedValue(READY);
    expect(await cfg.run({ articleId: id }, ctx("run_1"))).toMatchObject({ outcome: "ready" });
    const [run] = await articleRuns();
    expect(run).toMatchObject({ siteId, articleId: id, mode: "paid", status: "succeeded", tokenBudget: ARTICLE_TOKEN_BUDGET, triggerRunId: "run_1" });
    const opts = h.write.mock.calls[0][1];
    expect(opts).toMatchObject({ siteId, accountId: "acct", articleId: id, runId: run.id, model: null, rewrite: false });
    expect(opts.budget.remaining).toBe(ARTICLE_TOKEN_BUDGET);
    const a = await article(id);
    expect(a).toMatchObject({ status: "ready", runId: run.id, title: READY.title, metaDescription: READY.metaDescription, slug: READY.slug, html: READY.html, error: null });
    expect(a.brief).toEqual(READY.brief);
    expect(a.checklist).toEqual(READY.checklist);
    expect(a.countsTowardCapAt).toBeInstanceOf(Date);
    expect(await articlesCountedThisMonth(h.db, siteId, "UTC", new Date())).toBe(1);
  });

  it("a failed outcome frees the slot and stores the fixed copy", async () => {
    const id = await addArticle();
    h.write.mockResolvedValue({ status: "failed" });
    await cfg.run({ articleId: id }, ctx("run_f"));
    expect(await article(id)).toMatchObject({ status: "failed", error: ARTICLE_FAILED_COPY, countsTowardCapAt: null });
    const [run] = await articleRuns();
    expect(run).toMatchObject({ status: "failed", error: ARTICLE_FAILED_COPY, internalError: "article: failed" });
  });

  it("no_key, over_cap and budget_hit use their own copy", async () => {
    expect(ARTICLE_RUN_COPY.budget_hit).toBe("HUI stopped this article at its token budget. Nothing was published. Try again.");
    for (const outcome of ["no_key", "over_cap", "budget_hit"] as const) {
      const id = await addArticle();
      h.write.mockResolvedValueOnce({ status: outcome });
      await cfg.run({ articleId: id }, ctx(`run_${outcome}`));
      expect(await article(id)).toMatchObject({ status: "failed", error: ARTICLE_RUN_COPY[outcome], countsTowardCapAt: null });
    }
  });

  it("at the month's cap the article fails uncounted and nothing is written", async () => {
    // Beta = Agency; fill the site to its cap.
    const { PLANS } = await import("@/lib/billing/plans");
    for (let i = 0; i < PLANS.agency.articlesPerSite; i++) {
      const extra = await addArticle();
      await h.db.update(articles).set({ status: "ready", countsTowardCapAt: new Date() }).where(eq(articles.id, extra));
      await h.db.insert(articleCapUses).values({ siteId, articleId: extra, countedAt: new Date() });
    }
    const id = await addArticle();
    expect(await cfg.run({ articleId: id }, ctx("run_cap"))).toMatchObject({ outcome: "cap_full" });
    expect(h.write).not.toHaveBeenCalled();
    expect(await article(id)).toMatchObject({ status: "failed", error: ARTICLE_RUN_COPY.cap_full, countsTowardCapAt: null });
  });

  it("an article that is not queued is left alone", async () => {
    const id = await addArticle("interviewing");
    expect(await cfg.run({ articleId: id }, ctx("run_nw"))).toMatchObject({ outcome: "not_writable" });
    expect(h.write).not.toHaveBeenCalled();
    expect((await article(id)).status).toBe("interviewing");
  });

  it("a retry reuses the run; onFailure fails the run and the article", async () => {
    const id = await addArticle();
    h.write.mockRejectedValueOnce(Object.assign(new Error("db blip"), { code: "ECONNRESET" }));
    await expect(cfg.run({ articleId: id }, ctx("run_r"))).rejects.toThrow();
    expect((await article(id)).status).toBe("writing");
    h.write.mockRejectedValueOnce(new Error("secret detail"));
    await expect(cfg.run({ articleId: id }, ctx("run_r", 2))).rejects.toBeInstanceOf(h.Abort);
    await cfg.onFailure({ payload: { articleId: id }, ctx: { run: { id: "run_r" } } });
    const rows = await articleRuns();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "failed", error: ARTICLE_FAILED_COPY });
    expect(rows[0].internalError).not.toContain("secret detail");
    expect(await article(id)).toMatchObject({ status: "failed", error: ARTICLE_FAILED_COPY, countsTowardCapAt: null });
  });

  it("passes rewrite through", async () => {
    const id = await addArticle();
    h.write.mockResolvedValue(READY);
    await cfg.run({ articleId: id, rewrite: true }, ctx("run_rw"));
    expect(h.write.mock.calls[0][1].rewrite).toBe(true);
  });

  it("a ready outcome for an article that moved on (discarded or taken over) fails the run quietly", async () => {
    const id = await addArticle();
    h.write.mockImplementation(async () => {
      // Another run took the article over while this one was writing.
      await h.db.update(articles).set({ runId: null }).where(eq(articles.id, id));
      return READY;
    });
    expect(await cfg.run({ articleId: id }, ctx("run_gone"))).toMatchObject({ outcome: "superseded" });
    const [run] = await articleRuns();
    expect(run).toMatchObject({ status: "failed", error: null, internalError: "article: superseded" });
    expect(run.finishedAt).toBeInstanceOf(Date);
    const a = await article(id);
    expect(a.html).toBeNull();
  });

  it("a failed Rewrite gives the written article back as ready, with the note", async () => {
    const id = await addArticle("queued", { html: "<p>Old</p>", title: "Old", countsTowardCapAt: new Date() });
    await h.db.insert(articleCapUses).values({ siteId, articleId: id, countedAt: new Date() });
    h.write.mockResolvedValue({ status: "budget_hit" });
    await cfg.run({ articleId: id, rewrite: true }, ctx("run_rwf"));
    expect(await article(id)).toMatchObject({ status: "ready", html: "<p>Old</p>", error: ARTICLE_RUN_COPY.budget_hit });
    expect(await articlesCountedThisMonth(h.db, siteId, "UTC", new Date())).toBe(1);
  });

  it("aborts on an invalid payload", async () => {
    for (const p of [{ articleId: "x" }, { articleId: "00000000-0000-4000-8000-000000000000", rewrite: "yes" }, null]) {
      await expect(cfg.run(p, ctx("r"))).rejects.toBeInstanceOf(h.Abort);
    }
    expect(await articleRuns()).toHaveLength(0);
  });

  it("enqueueWriteArticle triggers write-article with a global idempotency key", async () => {
    await enqueueWriteArticle("a1", "write:a1:1");
    expect(h.trigger).toHaveBeenCalledWith("write-article", { articleId: "a1" }, { idempotencyKey: "idem:write:a1:1", idempotencyKeyTTL: "1h" });
  });
});
