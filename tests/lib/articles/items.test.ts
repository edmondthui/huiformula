import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { articleCapUses, articleTopics, articles, interviewMessages, runs, sites, user } from "@/lib/db/schema";
import {
  articlesCountedThisMonth,
  discardArticle,
  localMonthBounds,
  markFailed,
  markWriting,
  rejectArticle,
  requeueForRewrite,
  retryArticle,
  startArticle,
} from "@/lib/articles/items";
import { ARTICLE_FAILED_COPY } from "@/lib/articles/types";
import { createTestDb } from "../../helpers/db";

let db: Db;
let siteId: string;
let otherSiteId: string;
let n = 0;

async function addTopic(sid = siteId, status: "suggested" | "accepted" | "rejected" = "accepted") {
  n += 1;
  const [t] = await db
    .insert(articleTopics)
    .values({ siteId: sid, title: `T${n}`, targetQuery: `q${n}`, queryKey: `q${n}`, intent: "informational", source: "manual", status })
    .returning();
  return t.id;
}

async function addArticle(status: "interviewing" | "queued" | "writing" | "ready" | "failed", extra: Partial<typeof articles.$inferInsert> = {}) {
  const topicId = await addTopic();
  const [a] = await db.insert(articles).values({ siteId, topicId, status, ...extra }).returning();
  // A counted article has its cap use, as markWriting records it.
  if (a.countsTowardCapAt) await db.insert(articleCapUses).values({ siteId, articleId: a.id, countedAt: a.countsTowardCapAt });
  return a;
}

const capUses = (articleId: string) => db.select().from(articleCapUses).where(eq(articleCapUses.articleId, articleId));

const NOW = new Date("2027-01-15T12:00:00Z");

beforeEach(async () => {
  db = await createTestDb();
  await db.insert(user).values({ id: "acct", name: "Owner", email: "owner@shop.example", emailVerified: true });
  const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://shop.example/", domain: "shop.example", timezone: "America/New_York" }).returning();
  siteId = s.id;
  const [o] = await db.insert(sites).values({ accountId: "acct", url: "https://other.example/", domain: "other.example" }).returning();
  otherSiteId = o.id;
});

describe("localMonthBounds", () => {
  it("handles New York in winter and across the March and November DST changes", () => {
    expect(localMonthBounds("America/New_York", new Date("2027-01-15T12:00:00Z"))).toEqual({
      start: new Date("2027-01-01T05:00:00Z"),
      end: new Date("2027-02-01T05:00:00Z"),
    });
    // March 2027: starts EST (UTC-5), ends EDT (UTC-4).
    expect(localMonthBounds("America/New_York", new Date("2027-03-20T12:00:00Z"))).toEqual({
      start: new Date("2027-03-01T05:00:00Z"),
      end: new Date("2027-04-01T04:00:00Z"),
    });
    // November 2027: starts EDT, ends EST.
    expect(localMonthBounds("America/New_York", new Date("2027-11-20T12:00:00Z"))).toEqual({
      start: new Date("2027-11-01T04:00:00Z"),
      end: new Date("2027-12-01T05:00:00Z"),
    });
  });

  it("handles a positive-offset zone and the year end", () => {
    // 2027-01-31T16:00Z is already Feb 1 in Tokyo (UTC+9).
    expect(localMonthBounds("Asia/Tokyo", new Date("2027-01-31T16:00:00Z"))).toEqual({
      start: new Date("2027-01-31T15:00:00Z"),
      end: new Date("2027-02-28T15:00:00Z"),
    });
    expect(localMonthBounds("Asia/Tokyo", new Date("2027-12-31T14:59:59Z"))).toEqual({
      start: new Date("2027-11-30T15:00:00Z"),
      end: new Date("2027-12-31T15:00:00Z"),
    });
    expect(localMonthBounds("Asia/Tokyo", new Date("2027-12-31T15:00:00Z"))).toEqual({
      start: new Date("2027-12-31T15:00:00Z"),
      end: new Date("2028-01-31T15:00:00Z"),
    });
  });

  it("falls back to UTC for an unknown zone", () => {
    expect(localMonthBounds("Not/AZone", NOW)).toEqual({ start: new Date("2027-01-01T00:00:00Z"), end: new Date("2027-02-01T00:00:00Z") });
  });
});

describe("articlesCountedThisMonth", () => {
  it("counts by the site's local month", async () => {
    await addArticle("writing", { countsTowardCapAt: new Date("2027-02-01T04:30:00Z") }); // Jan 31 23:30 in New York
    expect(await articlesCountedThisMonth(db, siteId, "America/New_York", new Date("2027-01-31T20:00:00Z"))).toBe(1);
    expect(await articlesCountedThisMonth(db, siteId, "America/New_York", new Date("2027-02-01T15:00:00Z"))).toBe(0);
  });

  it("ignores other sites and articles that never started writing", async () => {
    await addArticle("interviewing");
    const [t] = await db
      .insert(articleTopics)
      .values({ siteId: otherSiteId, title: "x", targetQuery: "x", queryKey: "x", intent: "informational", source: "manual", status: "accepted" })
      .returning();
    await db.insert(articles).values({ siteId: otherSiteId, topicId: t.id, status: "writing", countsTowardCapAt: NOW });
    expect(await articlesCountedThisMonth(db, siteId, "America/New_York", NOW)).toBe(0);
  });
});

describe("startArticle", () => {
  const opts = (topicId: string, over: Partial<Parameters<typeof startArticle>[1]> = {}) => ({ siteId, topicId, articlesPerSite: 5, interviews: true, now: NOW, ...over });

  it("creates an interviewing article, or a queued one with the interview skipped", async () => {
    const a = await startArticle(db, opts(await addTopic()));
    expect(a.ok).toBe(true);
    const [row] = await db.select().from(articles).where(eq(articles.id, (a as { articleId: string }).articleId));
    expect(row).toMatchObject({ status: "interviewing", interviewSkipped: false, countsTowardCapAt: null });

    const b = await startArticle(db, opts(await addTopic(), { interviews: false }));
    const [row2] = await db.select().from(articles).where(eq(articles.id, (b as { articleId: string }).articleId));
    expect(row2).toMatchObject({ status: "queued", interviewSkipped: true });
  });

  it("only accepted topics start", async () => {
    expect(await startArticle(db, opts(await addTopic(siteId, "suggested")))).toEqual({ ok: false, reason: "not_accepted" });
    expect(await startArticle(db, opts(await addTopic(siteId, "rejected")))).toEqual({ ok: false, reason: "not_accepted" });
    expect(await startArticle(db, opts(await addTopic(otherSiteId)))).toEqual({ ok: false, reason: "not_accepted" });
  });

  it("refuses an improve topic before any other check", async () => {
    const [t] = await db
      .insert(articleTopics)
      .values({ siteId, title: "Fix page", targetQuery: "fix page", queryKey: "fix page", intent: "informational", source: "ai", status: "accepted", kind: "improve", targetUrl: "https://shop.example/p" })
      .returning();
    expect(await startArticle(db, opts(t.id, { articlesPerSite: 0 }))).toEqual({ ok: false, reason: "improve" });
    expect(await db.select().from(articles).where(eq(articles.topicId, t.id))).toHaveLength(0);
  });

  it("returns the existing article for a topic that has one", async () => {
    const topicId = await addTopic();
    const first = (await startArticle(db, opts(topicId))) as { articleId: string };
    expect(await startArticle(db, opts(topicId))).toEqual({ ok: false, reason: "exists", articleId: first.articleId });
  });

  it("refuses at the cap", async () => {
    await addArticle("writing", { countsTowardCapAt: NOW });
    expect(await startArticle(db, opts(await addTopic(), { articlesPerSite: 1 }))).toEqual({ ok: false, reason: "cap" });
    expect((await startArticle(db, opts(await addTopic(), { articlesPerSite: 2 }))).ok).toBe(true);
  });

  it("does not count interviews that never started writing", async () => {
    await addArticle("interviewing");
    expect((await startArticle(db, opts(await addTopic(), { articlesPerSite: 1 }))).ok).toBe(true);
  });
});

describe("markWriting / markFailed", () => {
  async function addRun() {
    const [r] = await db.insert(runs).values({ siteId, type: "article", mode: "paid", status: "running", tokenBudget: 1 }).returning();
    return r.id;
  }

  it("markWriting links the run and keeps the first cap time (a retry of the same run is allowed)", async () => {
    const a = await addArticle("queued");
    const runId = await addRun();
    expect(await markWriting(db, a.id, runId, NOW, 5)).toBe("writing");
    const later = new Date("2027-01-20T00:00:00Z");
    expect(await markWriting(db, a.id, runId, later, 5)).toBe("writing");
    const [row] = await db.select().from(articles).where(eq(articles.id, a.id));
    expect(row).toMatchObject({ status: "writing", runId });
    expect(row.countsTowardCapAt).toEqual(NOW);
  });

  it("markWriting starts only from queued", async () => {
    const runId = await addRun();
    for (const status of ["interviewing", "ready", "failed"] as const) {
      const a = await addArticle(status);
      expect(await markWriting(db, a.id, runId, NOW, 5)).toBe("not_writable");
      expect((await db.select().from(articles).where(eq(articles.id, a.id)))[0].status).toBe(status);
    }
    const other = await addArticle("writing", { runId: await addRun() });
    expect(await markWriting(db, other.id, runId, NOW, 5)).toBe("not_writable");
    expect(await markWriting(db, "00000000-0000-4000-8000-000000000000", runId, NOW, 5)).toBe("not_writable");
  });

  it("cap race: two queued articles at cap-1, the second markWriting is cap_full and not counted", async () => {
    await addArticle("ready", { countsTowardCapAt: NOW });
    const first = await addArticle("queued");
    const second = await addArticle("queued");
    const results = await Promise.all([markWriting(db, first.id, await addRun(), NOW, 2), markWriting(db, second.id, await addRun(), NOW, 2)]);
    expect(results.sort()).toEqual(["cap_full", "writing"]);
    expect(await articlesCountedThisMonth(db, siteId, "America/New_York", NOW)).toBe(2);
    // A rewrite already counted never hits the cap again.
    const rewrite = await addArticle("queued", { countsTowardCapAt: NOW, html: "<p>x</p>" });
    expect(await markWriting(db, rewrite.id, await addRun(), NOW, 2)).toBe("writing");
  });

  it("markFailed only from queued or writing; the run guard and custom copy", async () => {
    const ready = await addArticle("ready");
    expect(await markFailed(db, ready.id, NOW)).toBe(false);
    expect((await db.select().from(articles).where(eq(articles.id, ready.id)))[0].status).toBe("ready");

    const mine = await addRun();
    const theirs = await addRun();
    const busy = await addArticle("writing", { runId: theirs });
    expect(await markFailed(db, busy.id, NOW, { runId: mine })).toBe(false);
    expect(await markFailed(db, busy.id, NOW, { runId: theirs, error: "Custom copy." })).toBe(true);
    expect((await db.select().from(articles).where(eq(articles.id, busy.id)))[0]).toMatchObject({ status: "failed", error: "Custom copy." });

    // With a run, only `writing` for that run: a stale run never fails a newly queued rewrite or retry.
    const queued = await addArticle("queued", { runId: theirs });
    expect(await markFailed(db, queued.id, NOW, { runId: theirs })).toBe(false);
    expect((await db.select().from(articles).where(eq(articles.id, queued.id)))[0].status).toBe("queued");
    expect(await markFailed(db, queued.id, NOW)).toBe(true);
  });

  it("a failed run before ready frees the slot; Rewrite/Unpublish never do", async () => {
    const fresh = await addArticle("writing", { countsTowardCapAt: NOW });
    await markFailed(db, fresh.id, NOW);
    const [f] = await db.select().from(articles).where(eq(articles.id, fresh.id));
    expect(f).toMatchObject({ status: "failed", error: ARTICLE_FAILED_COPY, countsTowardCapAt: null });

    // A failed Rewrite gives the written article back: ready, with the note, html and cap kept.
    const rewrite = await addArticle("writing", { countsTowardCapAt: NOW, html: "<p>done</p>" });
    expect(await markFailed(db, rewrite.id, NOW, { error: "Custom copy." })).toBe(true);
    const [r] = await db.select().from(articles).where(eq(articles.id, rewrite.id));
    expect(r).toMatchObject({ status: "ready", error: "Custom copy.", html: "<p>done</p>" });
    expect(r.countsTowardCapAt).toEqual(NOW);
    expect(await capUses(rewrite.id)).toHaveLength(1);
    expect(await articlesCountedThisMonth(db, siteId, "America/New_York", NOW)).toBe(1);
  });

  it("a failed first write frees its slot", async () => {
    const a = await addArticle("queued");
    expect(await markWriting(db, a.id, await addRun(), NOW, 1)).toBe("writing");
    expect(await capUses(a.id)).toHaveLength(1);
    expect(await articlesCountedThisMonth(db, siteId, "America/New_York", NOW)).toBe(1);
    expect(await markFailed(db, a.id, NOW)).toBe(true);
    expect(await capUses(a.id)).toHaveLength(0);
    expect(await articlesCountedThisMonth(db, siteId, "America/New_York", NOW)).toBe(0);
    // Try again counts it once more.
    expect(await retryArticle(db, siteId, a.id)).toBe(true);
    expect(await markWriting(db, a.id, await addRun(), NOW, 1)).toBe("writing");
    expect(await articlesCountedThisMonth(db, siteId, "America/New_York", NOW)).toBe(1);
  });

  it("a Rewrite doesn't count twice", async () => {
    const a = await addArticle("queued");
    expect(await markWriting(db, a.id, await addRun(), NOW, 1)).toBe("writing");
    await db.update(articles).set({ status: "ready", html: "<p>x</p>" }).where(eq(articles.id, a.id));
    expect(await requeueForRewrite(db, siteId, a.id)).toBe(true);
    // At the cap (1 of 1), the rewrite still starts, and counts nothing new.
    expect(await markWriting(db, a.id, await addRun(), new Date("2027-01-20T00:00:00Z"), 1)).toBe("writing");
    expect(await capUses(a.id)).toHaveLength(1);
    expect(await articlesCountedThisMonth(db, siteId, "America/New_York", NOW)).toBe(1);
  });
});

describe("discardArticle and rejectArticle", () => {
  async function withTranscript(status: "interviewing" | "ready" | "failed") {
    const a = await addArticle(status);
    await db.insert(interviewMessages).values([
      { articleId: a.id, role: "assistant", content: "q" },
      { articleId: a.id, role: "owner", content: "a" },
    ]);
    const [r] = await db.insert(runs).values({ siteId, type: "interview", mode: "paid", status: "succeeded", tokenBudget: 1, articleId: a.id }).returning();
    await db.update(articles).set({ runId: r.id }).where(eq(articles.id, a.id));
    return { a, runId: r.id };
  }

  it("discard deletes the article and its messages and frees the topic for startArticle", async () => {
    const { a, runId } = await withTranscript("interviewing");
    expect(await discardArticle(db, siteId, a.id)).toBe(true);
    expect(await db.select().from(articles).where(eq(articles.id, a.id))).toHaveLength(0);
    expect(await db.select().from(interviewMessages).where(eq(interviewMessages.articleId, a.id))).toHaveLength(0);
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run.articleId).toBeNull();
    const res = await startArticle(db, { siteId, topicId: a.topicId, articlesPerSite: 5, interviews: true, now: NOW });
    expect(res.ok).toBe(true);
  });

  it("discard only works on interviews of this site", async () => {
    const ready = await addArticle("ready");
    expect(await discardArticle(db, siteId, ready.id)).toBe(false);
    const interviewing = await addArticle("interviewing");
    expect(await discardArticle(db, otherSiteId, interviewing.id)).toBe(false);
    expect(await db.select().from(articles).where(eq(articles.id, interviewing.id))).toHaveLength(1);
  });

  it("write_again_later leaves the topic accepted; reject_topic sets it rejected", async () => {
    const one = await withTranscript("ready");
    expect(await rejectArticle(db, siteId, one.a.id, "write_again_later")).toBe(true);
    const [t1] = await db.select().from(articleTopics).where(eq(articleTopics.id, one.a.topicId));
    expect(t1.status).toBe("accepted");

    const two = await withTranscript("failed");
    expect(await rejectArticle(db, siteId, two.a.id, "reject_topic")).toBe(true);
    const [t2] = await db.select().from(articleTopics).where(eq(articleTopics.id, two.a.topicId));
    expect(t2.status).toBe("rejected");
    expect(t2.decidedAt).not.toBeNull();
    expect(await db.select().from(interviewMessages).where(eq(interviewMessages.articleId, two.a.id))).toHaveLength(0);
    const [run] = await db.select().from(runs).where(eq(runs.id, two.runId));
    expect(run.articleId).toBeNull();
  });

  it("rejecting a counted article keeps its slot used; discarding an interview changes nothing", async () => {
    const one = await addArticle("ready", { countsTowardCapAt: NOW, html: "<p>x</p>" });
    const two = await addArticle("ready", { countsTowardCapAt: NOW, html: "<p>y</p>" });
    expect(await articlesCountedThisMonth(db, siteId, "America/New_York", NOW)).toBe(2);
    expect(await rejectArticle(db, siteId, one.id, "write_again_later")).toBe(true);
    expect(await rejectArticle(db, siteId, two.id, "reject_topic")).toBe(true);
    expect(await articlesCountedThisMonth(db, siteId, "America/New_York", NOW)).toBe(2);
    // The site is still at its cap of 2: a new article can't start.
    expect(await startArticle(db, { siteId, topicId: await addTopic(), articlesPerSite: 2, interviews: true, now: NOW })).toEqual({ ok: false, reason: "cap" });

    const interview = await addArticle("interviewing");
    expect(await discardArticle(db, siteId, interview.id)).toBe(true);
    expect(await articlesCountedThisMonth(db, siteId, "America/New_York", NOW)).toBe(2);
    expect(await db.select().from(articleCapUses)).toHaveLength(2);
  });

  it("reject takes a queued article only while no article run is under way", async () => {
    const stuck = await addArticle("queued");
    await db.insert(runs).values({ siteId, type: "article", mode: "paid", status: "failed", tokenBudget: 1, articleId: stuck.id });
    expect(await rejectArticle(db, siteId, stuck.id, "write_again_later")).toBe(true);
    expect(await db.select().from(articles).where(eq(articles.id, stuck.id))).toHaveLength(0);

    for (const runStatus of ["queued", "running"] as const) {
      const busy = await addArticle("queued");
      await db.insert(runs).values({ siteId, type: "article", mode: "paid", status: runStatus, tokenBudget: 1, articleId: busy.id });
      expect(await rejectArticle(db, siteId, busy.id, "write_again_later")).toBe(false);
      expect(await db.select().from(articles).where(eq(articles.id, busy.id))).toHaveLength(1);
    }
  });

  it("reject refuses other statuses and other sites", async () => {
    for (const status of ["writing"] as const) {
      const a = await addArticle(status);
      expect(await rejectArticle(db, siteId, a.id, "write_again_later")).toBe(false);
    }
    const a = await addArticle("ready");
    expect(await rejectArticle(db, otherSiteId, a.id, "reject_topic")).toBe(false);
    expect(await db.select().from(articles).where(eq(articles.id, a.id))).toHaveLength(1);
  });
});

describe("retryArticle and requeueForRewrite", () => {
  it("retry moves failed to queued only", async () => {
    const failed = await addArticle("failed", { error: ARTICLE_FAILED_COPY });
    expect(await retryArticle(db, otherSiteId, failed.id)).toBe(false);
    expect(await retryArticle(db, siteId, failed.id)).toBe(true);
    const [row] = await db.select().from(articles).where(eq(articles.id, failed.id));
    expect(row).toMatchObject({ status: "queued", error: null });
    expect(await retryArticle(db, siteId, failed.id)).toBe(false);
  });

  it("rewrite moves ready to queued and keeps the cap time", async () => {
    const ready = await addArticle("ready", { countsTowardCapAt: NOW, html: "<p>x</p>" });
    expect(await requeueForRewrite(db, siteId, ready.id)).toBe(true);
    const [row] = await db.select().from(articles).where(eq(articles.id, ready.id));
    expect(row.status).toBe("queued");
    expect(row.countsTowardCapAt).toEqual(NOW);
    expect(await requeueForRewrite(db, siteId, ready.id)).toBe(false);
    // A stale publish note (from an earlier publish) doesn't follow the rewrite.
    const noted = await addArticle("ready", { html: "<p>x</p>", publishNote: "Old note." });
    expect(await requeueForRewrite(db, siteId, noted.id)).toBe(true);
    expect((await db.select().from(articles).where(eq(articles.id, noted.id)))[0].publishNote).toBeNull();
    const failed = await addArticle("failed");
    expect(await requeueForRewrite(db, siteId, failed.id)).toBe(false);
  });
});
