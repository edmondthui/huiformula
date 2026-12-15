"use server";

import { and, eq } from "drizzle-orm";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { enqueueWriteArticle } from "@/lib/articles/enqueue";
import { discardArticle, markFailed, queueInterview, rejectArticle, requeueForRewrite, retryArticle } from "@/lib/articles/items";
import { META_MAX, TITLE_MAX } from "@/lib/articles/write";
import { getSessionUser } from "@/lib/auth/auth";
import { getAccountEntitlement, hasPaidAccess } from "@/lib/billing/entitlement";
import { sanitizePlainText, sanitizeSectionHtml, sanitizeSlug } from "@/lib/connectors/sanitize";
import { db } from "@/lib/db/client";
import { articles, runSteps, runs } from "@/lib/db/schema";
import { getOwnedSite } from "@/lib/dashboard/owned-site";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An edited body longer than this is refused before sanitizing. */
const HTML_MAX = 200_000;

const articlePath = (siteId: string, articleId: string) => `/sites/${siteId}/articles/${articleId}`;

function back(siteId: string, articleId: string, q?: string): never {
  redirect(q ? `${articlePath(siteId, articleId)}?q=${q}` : articlePath(siteId, articleId));
}

/**
 * Session, owner, paid access and the article for every action. Non-owner, malformed id or another
 * site's article: 404. Owner without paid access: back to the (locked) Articles tab. A paused site:
 * actions that start writing go back with `q=paused`; decisions on existing articles stay open
 * (`allowPaused`).
 */
async function requireArticle(siteId: string, articleId: unknown, allowPaused = false): Promise<string> {
  const user = await getSessionUser(await headers());
  const path = typeof articleId === "string" && UUID.test(articleId) ? articlePath(siteId, articleId) : `/sites/${siteId}/articles`;
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(path)}`);
  const site = await getOwnedSite(db, siteId, user.id);
  if (!site) notFound();
  if (typeof articleId !== "string" || !UUID.test(articleId)) notFound();
  const [row] = await db.select({ id: articles.id }).from(articles).where(and(eq(articles.id, articleId), eq(articles.siteId, siteId)));
  if (!row) notFound();
  if (!hasPaidAccess(await getAccountEntitlement(db, user))) redirect(`/sites/${siteId}/articles`);
  if (site.pausedAt && !allowPaused) back(siteId, row.id, "paused");
  return row.id;
}

/**
 * Hands the article to `write-article`. The key is per hand-off (`now`), so a later Try again or
 * Rewrite always starts a new run. A failed hand-off fails the article (fixed copy, Try again).
 */
async function handOff(siteId: string, articleId: string, now: Date, rewrite: boolean): Promise<never> {
  let started = true;
  try {
    await enqueueWriteArticle(articleId, `write-article:${articleId}:${now.getTime()}`, { rewrite });
  } catch (err) {
    started = false;
    console.error("write article hand-off failed:", err instanceof Error ? err.name : "unknown error");
    await markFailed(db, articleId, new Date());
  }
  back(siteId, articleId, started ? "writing" : "not_started");
}

/** Write it now: ends the interview and starts writing. Refused while a reply is streaming. */
export async function writeNow(siteId: string, articleId: string): Promise<void> {
  const id = await requireArticle(siteId, articleId);
  const now = new Date();
  const res = await queueInterview(db, siteId, id, now);
  if (res === "reply_running") back(siteId, id, "reply_running");
  // Already past the interview (a double submit, another tab): just show where it is.
  if (res === "not_interviewing") back(siteId, id);
  await handOff(siteId, id, now, false);
}

/** Throws away an unfinished interview; the topic is free again. */
export async function discard(siteId: string, articleId: string): Promise<void> {
  const id = await requireArticle(siteId, articleId, true);
  if (!(await discardArticle(db, siteId, id))) back(siteId, id, "not_discardable");
  redirect(`/sites/${siteId}/articles?q=article_discarded`);
}

/** Reject: `write_again_later` frees the topic; `reject_topic` rejects it too. */
export async function reject(siteId: string, articleId: string, mode: "write_again_later" | "reject_topic"): Promise<void> {
  const id = await requireArticle(siteId, articleId, true);
  if (mode !== "write_again_later" && mode !== "reject_topic") notFound();
  if (!(await rejectArticle(db, siteId, id, mode))) back(siteId, id, "not_rejectable");
  redirect(`/sites/${siteId}/articles?q=article_rejected`);
}

/** Whether an earlier run of this article already added the interview to the story file. */
async function interviewLearned(articleId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: runSteps.id })
    .from(runSteps)
    .innerJoin(runs, eq(runs.id, runSteps.runId))
    .where(and(eq(runs.articleId, articleId), eq(runs.type, "article"), eq(runSteps.name, "profile_update"), eq(runSteps.status, "ok")))
    .limit(1);
  return Boolean(row);
}

/** Try again after a failed run: same row and transcript, a new writing run. */
export async function retry(siteId: string, articleId: string): Promise<void> {
  const id = await requireArticle(siteId, articleId);
  const now = new Date();
  if (!(await retryArticle(db, siteId, id))) back(siteId, id, "not_retryable");
  await handOff(siteId, id, now, await interviewLearned(id));
}

/** Rewrite a ready article from the same interview (never counts as a new article). */
export async function rewrite(siteId: string, articleId: string): Promise<void> {
  const id = await requireArticle(siteId, articleId);
  const now = new Date();
  if (!(await requeueForRewrite(db, siteId, id))) back(siteId, id, "not_rewritable");
  await handOff(siteId, id, now, true);
}

const field = (fd: FormData, name: string): string => {
  const v = fd.get(name);
  return typeof v === "string" ? v : "";
};

/**
 * Saves the owner's edits (form fields `title`, `metaDescription`, `slug`, `html`), sanitized like
 * the writer's output. Only while `ready`; anything invalid changes nothing (`q=invalid_edit`).
 */
export async function saveEdits(siteId: string, articleId: string, formData: FormData): Promise<void> {
  const id = await requireArticle(siteId, articleId, true);
  const fd = formData instanceof FormData ? formData : new FormData();
  const title = sanitizePlainText(field(fd, "title"), TITLE_MAX);
  const metaDescription = sanitizePlainText(field(fd, "metaDescription"), META_MAX);
  const slug = sanitizeSlug(field(fd, "slug"));
  const rawHtml = field(fd, "html");
  const html = rawHtml.length > HTML_MAX ? "" : sanitizeSectionHtml(rawHtml);
  if (!title || !metaDescription || !slug || html === "") back(siteId, id, "invalid_edit");
  const saved = await db
    .update(articles)
    .set({ title, metaDescription, slug, html, updatedAt: new Date() })
    .where(and(eq(articles.id, id), eq(articles.siteId, siteId), eq(articles.status, "ready")))
    .returning({ id: articles.id });
  if (saved.length === 0) back(siteId, id, "not_editable");
  back(siteId, id, "saved");
}
