/**
 * The article page's data (plan 7): one article of a site with its interview, writing progress and
 * review fields. Stored AI output is untrusted: the HTML is sanitized again here before display,
 * and the brief and checklist are parsed (anything malformed reads as null).
 */
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { needsReply } from "@/lib/articles/interview";
import { httpUrl } from "@/lib/articles/publish";
import type { ArticleStatus } from "@/lib/articles/types";
import { briefSchema, reviewSchema, WRITE_STEP_LABELS, type Brief, type ChecklistItem, type WriteStep } from "@/lib/articles/write";
import { connectorForSite } from "@/lib/connectors/registry";
import { sanitizeSectionHtml } from "@/lib/connectors/sanitize";
import type { Connector } from "@/lib/connectors/types";
import type { Db } from "@/lib/db/client";
import { articleTopics, articles, connections, interviewMessages, runSteps, runs, siteWritingProfiles } from "@/lib/db/schema";
import type { Intent } from "@/lib/topics/types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ArticleMessage {
  id: string;
  role: "assistant" | "owner";
  content: string;
}

export interface ProgressStep {
  key: string;
  label: string;
  done: boolean;
}

export interface ArticleView {
  id: string;
  status: ArticleStatus;
  topic: { title: string; intent: Intent };
  messages: ArticleMessage[];
  /** The interviewer said it has enough (`ready_to_write`). */
  readyToWrite: boolean;
  /** The owner's last message has no reply and none is streaming: the chat offers Try again. */
  needsReply: boolean;
  /** The site's voice was learned (or found too little text): the chat need not wait for it. */
  voiceBuilt: boolean;
  /** Writing steps while `queued` / `writing`; null otherwise. */
  progress: ProgressStep[] | null;
  title: string | null;
  metaDescription: string | null;
  slug: string | null;
  /** Sanitized for display. */
  html: string | null;
  brief: Brief | null;
  checklist: ChecklistItem[] | null;
  /** Fixed copy, or (after a refused publish/unpublish) the platform's refusal as the connector words it, scrubbed. */
  error: string | null;
  publishNote: string | null;
  /** The post's link (WordPress post or Shopify blog article): http(s) only, else null. */
  wpPostUrl: string | null;
  /** HUI created the post itself, on WordPress or Shopify (so Unpublish, not Mark as unpublished). */
  onWordPress: boolean;
  /** The category (Shopify: blog) chosen in Edit; null = WordPress's default category, or the store's first blog. */
  categoryId: number | null;
  platform: "wordpress" | "shopify" | "manual";
}

/** The steps every writing run takes; `voice_bootstrap` and `profile_update` show only when they ran. */
const CORE_STEPS: WriteStep[] = ["brief", "draft", "article_humanize", "self_review", "seo_pass"];
const OPTIONAL_STEPS: WriteStep[] = ["voice_bootstrap", "profile_update"];

async function progressFor(db: Db, status: ArticleStatus, runId: string | null): Promise<ProgressStep[] | null> {
  if (status !== "queued" && status !== "writing") return null;
  // While queued, `runId` is still an earlier run (a retry or rewrite): nothing of the next run has happened.
  const names = new Set<string>();
  if (status === "writing" && runId) {
    const rows = await db.select({ name: runSteps.name }).from(runSteps).where(eq(runSteps.runId, runId));
    for (const r of rows) names.add(r.name);
  }
  const steps = [...OPTIONAL_STEPS.filter((s) => names.has(s)), ...CORE_STEPS];
  return steps.map((key) => ({ key, label: WRITE_STEP_LABELS[key], done: names.has(key) }));
}

const checklistSchema = reviewSchema.shape.checklist;

function parsed<T>(schema: z.ZodType<T>, value: unknown): T | null {
  if (value === null || value === undefined) return null;
  const r = schema.safeParse(value);
  return r.success ? r.data : null;
}

/** The article when it belongs to `siteId` (the caller has checked the owner); null otherwise. */
export async function buildArticleView(db: Db, siteId: string, articleId: string): Promise<ArticleView | null> {
  if (!UUID.test(articleId)) return null;
  const [row] = await db
    .select({
      id: articles.id,
      status: articles.status,
      title: articles.title,
      metaDescription: articles.metaDescription,
      slug: articles.slug,
      html: articles.html,
      brief: articles.brief,
      checklist: articles.checklist,
      error: articles.error,
      publishNote: articles.publishNote,
      wpPostUrl: articles.wpPostUrl,
      wpPostId: articles.wpPostId,
      categoryId: articles.categoryId,
      runId: articles.runId,
      readyToWriteAt: articles.readyToWriteAt,
      topicTitle: articleTopics.title,
      intent: articleTopics.intent,
    })
    .from(articles)
    .innerJoin(articleTopics, eq(articleTopics.id, articles.topicId))
    .where(and(eq(articles.id, articleId), eq(articles.siteId, siteId)));
  if (!row) return null;

  const [messages, pending, [profile], [connection], progress] = await Promise.all([
    db
      .select({ id: interviewMessages.id, role: interviewMessages.role, content: interviewMessages.content })
      .from(interviewMessages)
      .where(eq(interviewMessages.articleId, articleId))
      .orderBy(asc(interviewMessages.createdAt), asc(interviewMessages.id)),
    row.status === "interviewing" ? needsReply(db, articleId) : false,
    db.select({ voiceBuiltAt: siteWritingProfiles.voiceBuiltAt }).from(siteWritingProfiles).where(eq(siteWritingProfiles.siteId, siteId)),
    db.select({ status: connections.status, platform: connections.platform }).from(connections).where(eq(connections.siteId, siteId)),
    progressFor(db, row.status, row.runId),
  ]);

  return {
    id: row.id,
    status: row.status,
    topic: { title: row.topicTitle, intent: row.intent },
    messages,
    readyToWrite: row.readyToWriteAt !== null,
    needsReply: pending,
    voiceBuilt: profile?.voiceBuiltAt != null,
    progress,
    title: row.title,
    metaDescription: row.metaDescription,
    slug: row.slug,
    html: row.html === null ? null : sanitizeSectionHtml(row.html),
    brief: parsed(briefSchema, row.brief),
    checklist: parsed(checklistSchema, row.checklist),
    error: row.error,
    publishNote: row.publishNote,
    wpPostUrl: httpUrl(row.wpPostUrl),
    onWordPress: row.wpPostId !== null,
    categoryId: row.categoryId,
    platform: connection && connection.status !== "disconnected" ? connection.platform : "manual",
  };
}

/** How long the Edit form's picker waits for the site's categories or blogs (the client's own limit is 20 s). */
export const CATEGORIES_TIMEOUT_MS = 5_000;

/**
 * The site's WordPress categories (Shopify: its blogs) for the Edit form's picker; null for a site
 * HUI can't publish to, or when the site didn't answer within CATEGORIES_TIMEOUT_MS (the picker is
 * then left out and the chosen one, or the default, is kept).
 */
export async function articleCategories(
  db: Db,
  siteId: string,
  connectorFor: (db: Db, siteId: string) => Promise<Connector> = connectorForSite,
): Promise<{ id: number; name: string }[] | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("categories timed out")), CATEGORIES_TIMEOUT_MS);
  });
  try {
    const load = async () => {
      const connector = await connectorFor(db, siteId);
      if (!connector.categoryOptions) return null;
      return await connector.categoryOptions();
    };
    return await Promise.race([load(), timeout]);
  } catch (err) {
    console.warn("article: categories unavailable", err instanceof Error ? err.name : "unknown");
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export type VoiceWait = { wait: false } | { wait: true; start: string | null };

/**
 * Whether an interview should wait for the site's voice before its opening question, and whether
 * a `build-voice` run must be started (`start` = its idempotency key). No wait once the voice is
 * built. A voice run queued or running: wait. One that ended after this article began (failed, or
 * found too little text): go ahead without a voice. Otherwise start one, keyed on the site and its
 * latest voice run, so repeated page loads before the run's row exists share one run, and a site
 * whose voice run failed earlier gets one more try for this interview.
 */
export async function voiceWait(db: Db, siteId: string, articleId: string): Promise<VoiceWait> {
  const [[profile], [article], [latest]] = await Promise.all([
    db.select({ voiceBuiltAt: siteWritingProfiles.voiceBuiltAt }).from(siteWritingProfiles).where(eq(siteWritingProfiles.siteId, siteId)),
    db.select({ createdAt: articles.createdAt }).from(articles).where(and(eq(articles.id, articleId), eq(articles.siteId, siteId))),
    db
      .select({ id: runs.id, status: runs.status, finishedAt: runs.finishedAt })
      .from(runs)
      .where(and(eq(runs.siteId, siteId), eq(runs.type, "voice")))
      .orderBy(sql`${runs.startedAt} desc nulls last`, desc(runs.id))
      .limit(1),
  ]);
  if (profile?.voiceBuiltAt != null) return { wait: false };
  if (latest && (latest.status === "queued" || latest.status === "running")) return { wait: true, start: null };
  if (latest?.finishedAt && article && latest.finishedAt >= article.createdAt) return { wait: false };
  return { wait: true, start: `build-voice:${siteId}:${latest?.id ?? "none"}` };
}
