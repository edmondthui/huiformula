"use server";

import { and, eq } from "drizzle-orm";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { enqueuePublishArticle, enqueueWriteArticle } from "@/lib/articles/enqueue";
import { discardArticle, markFailed, queueInterview, rejectArticle, requeueForRewrite, retryArticle } from "@/lib/articles/items";
import { abandonPublish, markPublishedManually, markUnpublishedManually, startPublishing } from "@/lib/articles/publish";
import { PARTIAL_PUBLISH_COPY } from "@/lib/articles/types";
import { META_MAX, TITLE_MAX } from "@/lib/articles/write";
import { getSessionUser } from "@/lib/auth/auth";
import { getSiteEntitlement, hasPaidAccess } from "@/lib/billing/entitlement";
import { sanitizePlainText, sanitizeSectionHtml, sanitizeSlug } from "@/lib/connectors/sanitize";
import { db } from "@/lib/db/client";
import { articles, connections, runSteps, runs } from "@/lib/db/schema";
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
 * (`allowPaused`). `needsPlan: false` skips the paid check (Unpublish only takes HUI's own article
 * out of view, so a store whose Shopify plan lapsed can still do it).
 */
async function requireArticle(siteId: string, articleId: unknown, allowPaused = false, needsPlan = true): Promise<string> {
  const user = await getSessionUser(await headers());
  const path = typeof articleId === "string" && UUID.test(articleId) ? articlePath(siteId, articleId) : `/sites/${siteId}/articles`;
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(path)}`);
  const site = await getOwnedSite(db, siteId, user.id);
  if (!site) notFound();
  if (typeof articleId !== "string" || !UUID.test(articleId)) notFound();
  const [row] = await db.select({ id: articles.id }).from(articles).where(and(eq(articles.id, articleId), eq(articles.siteId, siteId)));
  if (!row) notFound();
  if (needsPlan && !hasPaidAccess(await getSiteEntitlement(db, user, siteId))) redirect(`/sites/${siteId}/articles`);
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
 * The Edit form's category (Shopify: blog): empty = the default (null); undefined when it isn't a
 * valid id. Any positive safe integer: Shopify blog ids run to 11–12 digits and more.
 */
function categoryField(raw: string): number | null | undefined {
  if (raw.trim() === "") return null;
  if (!/^[1-9]\d{0,15}$/.test(raw.trim())) return undefined;
  const id = Number(raw.trim());
  return Number.isSafeInteger(id) ? id : undefined;
}

/**
 * Saves the owner's edits (form fields `title`, `metaDescription`, `slug`, `html`, `categoryId`), sanitized like
 * the writer's output. Only while `ready`; anything invalid changes nothing (`q=invalid_edit`).
 */
export async function saveEdits(siteId: string, articleId: string, formData: FormData): Promise<void> {
  const id = await requireArticle(siteId, articleId, true);
  const fd = formData instanceof FormData ? formData : new FormData();
  const category = categoryField(field(fd, "categoryId"));
  if (category === undefined) back(siteId, id, "invalid_edit");
  const title = sanitizePlainText(field(fd, "title"), TITLE_MAX);
  const metaDescription = sanitizePlainText(field(fd, "metaDescription"), META_MAX);
  const slug = sanitizeSlug(field(fd, "slug"));
  const rawHtml = field(fd, "html");
  const html = rawHtml.length > HTML_MAX ? "" : sanitizeSectionHtml(rawHtml);
  if (!title || !metaDescription || !slug || html === "") back(siteId, id, "invalid_edit");
  const saved = await db
    .update(articles)
    .set({ title, metaDescription, slug, html, categoryId: category, updatedAt: new Date() })
    .where(and(eq(articles.id, id), eq(articles.siteId, siteId), eq(articles.status, "ready")))
    .returning({ id: articles.id });
  if (saved.length === 0) back(siteId, id, "not_editable");
  back(siteId, id, "saved");
}

/** The site's WordPress connection status, or null when it has none (or it was disconnected). */
async function wordpressStatus(siteId: string): Promise<"active" | "error" | null> {
  const [row] = await db.select({ status: connections.status }).from(connections).where(eq(connections.siteId, siteId));
  return row && row.status !== "disconnected" ? row.status : null;
}

/** Approve (WordPress sites): `ready` → `publishing` first, then the `publish-article` hand-off. A failed hand-off gives the article back. */
export async function approve(siteId: string, articleId: string): Promise<void> {
  const id = await requireArticle(siteId, articleId, true);
  if ((await wordpressStatus(siteId)) !== "active") back(siteId, id, "not_connected");
  const now = new Date();
  if (!(await startPublishing(db, siteId, id, now))) back(siteId, id, "not_approvable");
  let started = true;
  try {
    await enqueuePublishArticle(siteId, id, "publish", `publish-article:${id}:publish:${now.getTime()}`);
  } catch (err) {
    started = false;
    console.error("publish hand-off failed:", err instanceof Error ? err.name : "unknown error");
    await abandonPublish(db, id, "publish");
  }
  back(siteId, id, started ? "publishing" : "not_started");
}

/**
 * Hands a published WordPress article to `publish-article` (`unpublish` or `retry_meta`). The
 * article stays `published` until the task is done; the key names its current state, so a double
 * submit runs once.
 */
async function handOffPublished(siteId: string, articleId: string, action: "unpublish" | "retry_meta", flash: string): Promise<never> {
  const [row] = await db.select({ updatedAt: articles.updatedAt }).from(articles).where(eq(articles.id, articleId));
  let started = true;
  try {
    await enqueuePublishArticle(siteId, articleId, action, `publish-article:${articleId}:${action}:${row.updatedAt.getTime()}`);
  } catch (err) {
    started = false;
    console.error("publish hand-off failed:", err instanceof Error ? err.name : "unknown error");
  }
  back(siteId, articleId, started ? flash : "not_started");
}

async function publishedOnWordPress(siteId: string, articleId: string) {
  const [row] = await db
    .select({ status: articles.status, wpPostId: articles.wpPostId, publishNote: articles.publishNote })
    .from(articles)
    .where(and(eq(articles.id, articleId), eq(articles.siteId, siteId)));
  return row && row.status === "published" && row.wpPostId !== null ? row : null;
}

/** Unpublish (WordPress): the post goes to WordPress's trash, then the article back to `ready`. */
export async function unpublish(siteId: string, articleId: string): Promise<void> {
  const id = await requireArticle(siteId, articleId, true, false);
  if (!(await publishedOnWordPress(siteId, id))) back(siteId, id, "not_unpublishable");
  await handOffPublished(siteId, id, "unpublish", "unpublishing");
}

/** Retry meta, after a publish that created the post but couldn't set its meta description. */
export async function retryMeta(siteId: string, articleId: string): Promise<void> {
  const id = await requireArticle(siteId, articleId, true);
  const row = await publishedOnWordPress(siteId, id);
  if (!row || row.publishNote !== PARTIAL_PUBLISH_COPY) back(siteId, id, "not_partial");
  await handOffPublished(siteId, id, "retry_meta", "retrying_meta");
}

/** Mark as published, for sites HUI can't publish to (the owner pasted it in themselves). */
export async function markPublished(siteId: string, articleId: string): Promise<void> {
  const id = await requireArticle(siteId, articleId, true);
  if ((await wordpressStatus(siteId)) !== null || !(await markPublishedManually(db, siteId, id))) back(siteId, id, "not_markable");
  back(siteId, id, "marked_published");
}

/** Mark as unpublished: back to `ready`, for an article HUI didn't post to WordPress itself. */
export async function markUnpublished(siteId: string, articleId: string): Promise<void> {
  const id = await requireArticle(siteId, articleId, true);
  if (!(await markUnpublishedManually(db, siteId, id))) back(siteId, id, "not_markable");
  back(siteId, id, "marked_unpublished");
}
