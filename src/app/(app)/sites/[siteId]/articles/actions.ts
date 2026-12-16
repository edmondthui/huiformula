"use server";

import { and, eq } from "drizzle-orm";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/auth";
import { enqueueBuildVoice, enqueueWriteArticle } from "@/lib/articles/enqueue";
import { markFailed, startArticle } from "@/lib/articles/items";
import { getSiteEntitlement, hasPaidAccess, type Entitlement } from "@/lib/billing/entitlement";
import { db } from "@/lib/db/client";
import { articleTopics, sites } from "@/lib/db/schema";
import { voiceWait } from "@/lib/dashboard/article";
import { getOwnedSite } from "@/lib/dashboard/owned-site";
import { enqueueTopics } from "@/lib/topics/enqueue";
import { getCredentialSummary } from "@/lib/ai/credentials";
import { addManualTopic, setTopicIntent, setTopicStatus, topicsRunsSince } from "@/lib/topics/items";
import { TOPIC_PAGE, TOPIC_PAGE_MAX } from "@/lib/dashboard/topics";
import { INTENTS, isIntent, TOPIC_KINDS, TOPIC_STATUSES, type Intent, type TopicStatus } from "@/lib/topics/types";

/** The articles tab's filters, kept across the redirect. Untrusted: unknown values are dropped. */
export interface ArticleFilters {
  intent?: string;
  kind?: string;
  status?: string;
  /** The page size the tab was showing; kept only when it is a valid one (100..1000, whole pages). */
  limit?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** On-demand suggestions: at most this many topics runs per site in the last 24 hours. */
const SUGGEST_LIMIT = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

function back(siteId: string, filters: ArticleFilters | undefined, q: string, since?: number): never {
  const params = new URLSearchParams();
  const intent = filters?.intent;
  const kind = filters?.kind;
  const status = filters?.status;
  if (typeof kind === "string" && (TOPIC_KINDS as readonly string[]).includes(kind)) params.set("kind", kind);
  if (typeof intent === "string" && (INTENTS as readonly string[]).includes(intent)) params.set("intent", intent);
  if (typeof status === "string" && (TOPIC_STATUSES as readonly string[]).includes(status)) params.set("status", status);
  const limit = filters?.limit;
  if (typeof limit === "number" && Number.isInteger(limit) && limit > TOPIC_PAGE && limit <= TOPIC_PAGE_MAX && limit % TOPIC_PAGE === 0) {
    params.set("limit", String(limit));
  }
  params.set("q", q);
  if (since !== undefined) params.set("since", String(since));
  redirect(`/sites/${siteId}/articles?${params.toString()}`);
}

/**
 * Session, owner and paid-access re-check for every action. Non-owner: 404. Owner without paid
 * access: back to the (locked) tab. Paused site: `suggestMore` (which makes HUI spend on the site)
 * goes back with `q=paused`; decisions on existing topics stay open (`allowPaused`).
 */
async function requirePaidOwner(siteId: string, allowPaused = false): Promise<{ userId: string; entitlement: Entitlement }> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(`/sites/${siteId}/articles`)}`);
  const site = await getOwnedSite(db, siteId, user.id);
  if (!site) notFound();
  const entitlement = await getSiteEntitlement(db, user, siteId);
  if (!hasPaidAccess(entitlement)) redirect(`/sites/${siteId}/articles`);
  if (site.pausedAt && !allowPaused) redirect(`/sites/${siteId}/articles?q=paused`);
  return { userId: user.id, entitlement };
}

/** The topic's id, when it belongs to this (already owner-checked) site; else 404. */
async function requireTopic(siteId: string, topicId: unknown): Promise<string> {
  if (typeof topicId !== "string" || !UUID.test(topicId)) notFound();
  const [topic] = await db
    .select({ id: articleTopics.id })
    .from(articleTopics)
    .where(and(eq(articleTopics.id, topicId), eq(articleTopics.siteId, siteId)));
  if (!topic) notFound();
  return topic.id;
}

async function decide(siteId: string, topicId: string, status: TopicStatus, q: string, filters?: ArticleFilters): Promise<never> {
  await requirePaidOwner(siteId, true);
  const id = await requireTopic(siteId, topicId);
  const res = await setTopicStatus(db, siteId, id, status);
  if (res === "not_found") notFound();
  back(siteId, filters, res === "page_taken" ? "page_taken" : q);
}

export async function acceptTopic(siteId: string, topicId: string, filters?: ArticleFilters): Promise<void> {
  await decide(siteId, topicId, "accepted", "accepted", filters);
}

export async function rejectTopic(siteId: string, topicId: string, filters?: ArticleFilters): Promise<void> {
  await decide(siteId, topicId, "rejected", "rejected", filters);
}

/** Puts a topic back to `suggested`. */
export async function restoreTopic(siteId: string, topicId: string, filters?: ArticleFilters): Promise<void> {
  await decide(siteId, topicId, "suggested", "restored", filters);
}

export async function changeIntent(siteId: string, topicId: string, intent: Intent, filters?: ArticleFilters): Promise<void> {
  await requirePaidOwner(siteId, true);
  const id = await requireTopic(siteId, topicId);
  if (!isIntent(intent)) notFound();
  if (!(await setTopicIntent(db, siteId, id, intent))) notFound();
  back(siteId, filters, "intent");
}

/** Form-data entry for `changeIntent`: the select is named `intent`, so a plain form post saves without JavaScript. */
export async function changeIntentForm(siteId: string, topicId: string, filters: ArticleFilters | undefined, formData: FormData): Promise<void> {
  const intent = formData instanceof FormData ? formData.get("intent") : null;
  await changeIntent(siteId, topicId, intent as Intent, filters);
}

const field = (formData: FormData, name: string): string | undefined => {
  const v = formData.get(name);
  return typeof v === "string" ? v : undefined;
};

/**
 * Adds a topic typed by the owner (form fields `title`, `targetQuery`, `intent`; optional
 * `filterIntent` / `filterStatus` / `filterLimit` carry the tab's filters). An existing topic with the same query
 * is moved to accepted instead (`q=promoted`, or `q=promoted_improve` when it is an improve topic;
 * `q=page_taken` when that rejected improve topic's page is already taken).
 */
export async function addTopic(siteId: string, formData: FormData): Promise<void> {
  await requirePaidOwner(siteId, true);
  const fd = formData instanceof FormData ? formData : new FormData();
  const filters: ArticleFilters = { intent: field(fd, "filterIntent"), kind: field(fd, "filterKind"), status: field(fd, "filterStatus"), limit: /^\d+$/.test(field(fd, "filterLimit") ?? "") ? Number(field(fd, "filterLimit")) : undefined };
  const title = field(fd, "title");
  const targetQuery = field(fd, "targetQuery");
  const intent = field(fd, "intent");
  if (title === undefined || targetQuery === undefined || !isIntent(intent)) back(siteId, filters, "invalid");
  const res = await addManualTopic(db, siteId, { title, targetQuery, intent });
  if (!res.ok) back(siteId, filters, res.reason);
  back(siteId, filters, res.improve ? "promoted_improve" : res.promoted ? "promoted" : "added");
}

/**
 * "Suggest more topics": one on-demand topics run, refused after 3 topics runs in the last 24 hours
 * (a queued one counts) and while one is queued or running: the run is reserved as a `queued` row
 * before the hand-off (`enqueueTopics`), and the one-active-topics-run index lets a double click
 * reserve only once (`q=running`). No AI key: `q=no_key`. A failed hand-off fails the reserved row
 * (`q=not_started`), so the next click can try again.
 */
export async function suggestMore(siteId: string, filters?: ArticleFilters): Promise<void> {
  const { userId } = await requirePaidOwner(siteId);
  // A direct request without a key would enqueue a run that ends `no_key` and still use a daily slot.
  if (!(await getCredentialSummary(db, userId))) back(siteId, filters, "no_key");
  const runs = await topicsRunsSince(db, siteId, new Date(Date.now() - DAY_MS));
  if (runs.count >= SUGGEST_LIMIT) back(siteId, filters, "limit");
  // The tab shows "suggesting" from this time until a topics run reserved after it has finished.
  const since = Date.now();
  let runId: string | null;
  try {
    runId = await enqueueTopics(db, siteId, "manual");
  } catch (err) {
    console.error("suggest topics hand-off failed:", err instanceof Error ? err.name : "unknown error");
    back(siteId, filters, "not_started");
  }
  if (runId === null) back(siteId, filters, "running");
  back(siteId, filters, "suggesting", since);
}

/**
 * "Write article" on an accepted topic: starts its article (the month's article cap is checked
 * first: `q=article_cap`) and opens it. Interviews on: the interview, and the site's voice is
 * learned first when it never was. Interviews off: straight to writing. A topic that already has
 * an article opens that article.
 */
export async function writeArticleAction(siteId: string, topicId: string, filters?: ArticleFilters): Promise<void> {
  const { entitlement } = await requirePaidOwner(siteId);
  const id = await requireTopic(siteId, topicId);
  const [site] = await db.select({ interviews: sites.interviewsEnabled }).from(sites).where(eq(sites.id, siteId));
  const now = new Date();
  const res = await startArticle(db, { siteId, topicId: id, articlesPerSite: entitlement.articlesPerSite, interviews: site.interviews, now });
  if (!res.ok) {
    if (res.reason === "exists" && res.articleId) redirect(`/sites/${siteId}/articles/${res.articleId}`);
    back(siteId, filters, res.reason === "cap" ? "article_cap" : res.reason === "improve" ? "improve" : "not_accepted");
  }
  try {
    if (site.interviews) {
      const voice = await voiceWait(db, siteId, res.articleId);
      if (voice.wait && voice.start) await enqueueBuildVoice(siteId, voice.start);
    } else {
      await enqueueWriteArticle(res.articleId, `write-article:${res.articleId}:${now.getTime()}`);
    }
  } catch (err) {
    console.error("write article hand-off failed:", err instanceof Error ? err.name : "unknown error");
    // The interview goes ahead without a voice; a queued article fails so it can be tried again.
    if (!site.interviews) await markFailed(db, res.articleId, new Date());
  }
  redirect(`/sites/${siteId}/articles/${res.articleId}`);
}
