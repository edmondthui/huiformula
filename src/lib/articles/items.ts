/**
 * Article row lifecycle and the monthly per-site article cap (plan 7, Task 3). Every write is
 * scoped by `siteId`: an article of another site matches nothing and the call returns false.
 * `updated_at` has no automatic update, so each write sets it.
 */
import { and, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { articleTopics, articles, interviewMessages, runs, sites } from "@/lib/db/schema";
import { localDateAndHour } from "@/lib/daily/dispatch";
import { ARTICLE_FAILED_COPY, type ArticleStatus } from "./types";

/** The wall-clock fields of `at` in `timezone` (UTC when the zone is unknown), as a UTC-based ms value. */
function localWallClockMs(timezone: string, at: Date): number {
  const make = (tz: string) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = make(timezone);
  } catch {
    fmt = make("UTC");
  }
  const p = Object.fromEntries(fmt.formatToParts(at).map((x) => [x.type, x.value]));
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour) % 24, Number(p.minute), Number(p.second));
}

/** The UTC instant at which the wall clock in `timezone` reads `wallMs` (a UTC-based ms value). */
function instantForWallClock(timezone: string, wallMs: number): Date {
  let t = wallMs;
  // Two passes settle the offset even when it differs between the guess and the answer (DST).
  for (let i = 0; i < 3; i++) {
    const offset = localWallClockMs(timezone, new Date(t)) - t;
    t = wallMs - offset;
  }
  return new Date(t);
}

/** `[start, end)` of the calendar month containing `now` in `timezone`, as UTC instants. */
export function localMonthBounds(timezone: string, now: Date): { start: Date; end: Date } {
  const [year, month] = localDateAndHour(timezone, now).localDate.split("-").map(Number);
  return {
    start: instantForWallClock(timezone, Date.UTC(year, month - 1, 1)),
    end: instantForWallClock(timezone, Date.UTC(year, month, 1)),
  };
}

/** Articles of the site whose writing started in the current local month. */
export async function articlesCountedThisMonth(db: Db, siteId: string, timezone: string, now: Date): Promise<number> {
  const { start, end } = localMonthBounds(timezone, now);
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(articles)
    .where(and(eq(articles.siteId, siteId), gte(articles.countsTowardCapAt, start), lt(articles.countsTowardCapAt, end)));
  return row?.n ?? 0;
}

export type StartResult = { ok: true; articleId: string } | { ok: false; reason: "cap" | "not_accepted" | "exists"; articleId?: string };

/** Starts an article for an accepted topic: `interviewing`, or `queued` (interview skipped) when interviews are off. */
export async function startArticle(
  db: Db,
  opts: { siteId: string; topicId: string; articlesPerSite: number; interviews: boolean; now: Date },
): Promise<StartResult> {
  const { siteId, topicId, articlesPerSite, interviews, now } = opts;
  return db.transaction(async (tx) => {
    const [topic] = await tx
      .select({ status: articleTopics.status })
      .from(articleTopics)
      .where(and(eq(articleTopics.id, topicId), eq(articleTopics.siteId, siteId)));
    if (!topic || topic.status !== "accepted") return { ok: false, reason: "not_accepted" } as const;

    const [existing] = await tx.select({ id: articles.id }).from(articles).where(eq(articles.topicId, topicId));
    if (existing) return { ok: false, reason: "exists", articleId: existing.id } as const;

    const timezone = await siteTimezone(tx as unknown as Db, siteId);
    if ((await articlesCountedThisMonth(tx as unknown as Db, siteId, timezone, now)) >= articlesPerSite) {
      return { ok: false, reason: "cap" } as const;
    }

    const [created] = await tx
      .insert(articles)
      .values({
        siteId,
        topicId,
        status: interviews ? "interviewing" : "queued",
        interviewSkipped: !interviews,
        readyToWriteAt: interviews ? null : now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: articles.topicId })
      .returning({ id: articles.id });
    if (!created) {
      const [again] = await tx.select({ id: articles.id }).from(articles).where(eq(articles.topicId, topicId));
      return { ok: false, reason: "exists", articleId: again?.id } as const;
    }
    return { ok: true, articleId: created.id } as const;
  });
}

async function siteTimezone(db: Db, siteId: string): Promise<string> {
  const [s] = await db.select({ timezone: sites.timezone }).from(sites).where(eq(sites.id, siteId));
  return s?.timezone ?? "UTC";
}

export type MarkWritingResult = "writing" | "cap_full" | "not_writable";

/**
 * Writing begins: `writing`, linked to its run; the cap slot is taken once (a Rewrite keeps the
 * first). Only from `queued` (a retried article arrives as `queued`), or `writing` for this same
 * run (a retried attempt of it). Several interviews can pass `startArticle`'s cap check and start
 * writing together, so the cap is checked again here with the site row locked: an article not yet
 * counted is refused (`cap_full`, nothing changes) when the month is full.
 */
export async function markWriting(db: Db, articleId: string, runId: string, now: Date, articlesPerSite: number): Promise<MarkWritingResult> {
  return db.transaction(async (tx) => {
    const [found] = await tx.select({ siteId: articles.siteId }).from(articles).where(eq(articles.id, articleId));
    if (!found) return "not_writable";
    // Lock order: the site, then the article. Every markWriting of the site waits here.
    const [site] = await tx.select({ timezone: sites.timezone }).from(sites).where(eq(sites.id, found.siteId)).for("update");
    const [row] = await tx
      .select({ status: articles.status, runId: articles.runId, countsTowardCapAt: articles.countsTowardCapAt })
      .from(articles)
      .where(eq(articles.id, articleId))
      .for("update");
    if (!row || !site) return "not_writable";
    if (row.status !== "queued" && !(row.status === "writing" && row.runId === runId)) return "not_writable";
    if (row.countsTowardCapAt === null && (await articlesCountedThisMonth(tx as unknown as Db, found.siteId, site.timezone, now)) >= articlesPerSite) {
      return "cap_full";
    }
    await tx
      .update(articles)
      .set({ status: "writing", runId, error: null, countsTowardCapAt: sql`coalesce(${articles.countsTowardCapAt}, ${now})`, updatedAt: now })
      .where(eq(articles.id, articleId));
    return "writing";
  });
}

/**
 * The run failed: fixed copy (`error`, default ARTICLE_FAILED_COPY), and the cap slot is freed
 * unless the article had ever reached `ready`. Only from `queued` or `writing`; with `runId`, only
 * when the article is still `queued` or is `writing` for that run (a stale run never fails a newer
 * one). Returns false when nothing matched.
 */
export async function markFailed(db: Db, articleId: string, now: Date, opts: { error?: string; runId?: string } = {}): Promise<boolean> {
  const rows = await db
    .update(articles)
    .set({
      status: "failed",
      error: opts.error ?? ARTICLE_FAILED_COPY,
      countsTowardCapAt: sql`case when ${articles.html} is not null then ${articles.countsTowardCapAt} else null end`,
      updatedAt: now,
    })
    .where(
      and(
        eq(articles.id, articleId),
        opts.runId === undefined
          ? inArray(articles.status, ["queued", "writing"])
          : or(eq(articles.status, "queued"), and(eq(articles.status, "writing"), eq(articles.runId, opts.runId))),
      ),
    )
    .returning({ id: articles.id });
  return rows.length > 0;
}

/** Deletes an article and its transcript in one transaction, detaching runs that point at it. Returns false when nothing matched. */
async function deleteArticle(db: Db, siteId: string, articleId: string, from: ArticleStatus[], rejectTopic: boolean): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ topicId: articles.topicId })
      .from(articles)
      .where(and(eq(articles.id, articleId), eq(articles.siteId, siteId), inArray(articles.status, from)))
      .for("update");
    if (!row) return false;
    await tx.update(runs).set({ articleId: null }).where(eq(runs.articleId, articleId));
    await tx.update(articles).set({ runId: null }).where(eq(articles.id, articleId));
    await tx.delete(interviewMessages).where(eq(interviewMessages.articleId, articleId));
    await tx.delete(articles).where(eq(articles.id, articleId));
    if (rejectTopic) {
      const now = new Date();
      await tx
        .update(articleTopics)
        .set({ status: "rejected", decidedAt: now, updatedAt: now })
        .where(and(eq(articleTopics.id, row.topicId), eq(articleTopics.siteId, siteId)));
    }
    return true;
  });
}

/** Throws away an unfinished interview; the topic is free again. */
export async function discardArticle(db: Db, siteId: string, articleId: string): Promise<boolean> {
  return deleteArticle(db, siteId, articleId, ["interviewing"], false);
}

/** Rejects an article. `write_again_later` frees the topic; `reject_topic` also rejects it. */
export async function rejectArticle(db: Db, siteId: string, articleId: string, mode: "write_again_later" | "reject_topic"): Promise<boolean> {
  return deleteArticle(db, siteId, articleId, ["interviewing", "ready", "failed"], mode === "reject_topic");
}

/** Try again: `failed` becomes `queued` on the same row and transcript. */
export async function retryArticle(db: Db, siteId: string, articleId: string): Promise<boolean> {
  const rows = await db
    .update(articles)
    .set({ status: "queued", error: null, updatedAt: new Date() })
    .where(and(eq(articles.id, articleId), eq(articles.siteId, siteId), eq(articles.status, "failed")))
    .returning({ id: articles.id });
  return rows.length > 0;
}

/** Rewrite: `ready` becomes `queued`; the cap slot is kept, so a rewrite never counts again. */
export async function requeueForRewrite(db: Db, siteId: string, articleId: string): Promise<boolean> {
  const rows = await db
    .update(articles)
    .set({ status: "queued", error: null, updatedAt: new Date() })
    .where(and(eq(articles.id, articleId), eq(articles.siteId, siteId), eq(articles.status, "ready")))
    .returning({ id: articles.id });
  return rows.length > 0;
}

export type QueueInterviewResult = "queued" | "reply_running" | "not_interviewing";

/**
 * Write it now: `interviewing` becomes `queued`. Refused (`reply_running`, nothing changes) while
 * an interview reply is streaming, so the writer never misses the owner's last answer: the chat
 * route locks the article row before opening a turn, so the two serialize on it. An interview with
 * no owner answer is written as `interview_skipped`.
 */
export async function queueInterview(db: Db, siteId: string, articleId: string, now: Date): Promise<QueueInterviewResult> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ status: articles.status })
      .from(articles)
      .where(and(eq(articles.id, articleId), eq(articles.siteId, siteId)))
      .for("update");
    if (!row || row.status !== "interviewing") return "not_interviewing";
    const [running] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.articleId, articleId), eq(runs.type, "interview"), eq(runs.status, "running")))
      .limit(1);
    if (running) return "reply_running";
    const [answer] = await tx
      .select({ id: interviewMessages.id })
      .from(interviewMessages)
      .where(and(eq(interviewMessages.articleId, articleId), eq(interviewMessages.role, "owner")))
      .limit(1);
    await tx
      .update(articles)
      .set({ status: "queued", interviewSkipped: !answer, error: null, updatedAt: now })
      .where(eq(articles.id, articleId));
    return "queued";
  });
}
