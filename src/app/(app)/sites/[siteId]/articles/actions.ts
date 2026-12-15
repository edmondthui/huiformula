"use server";

import { and, eq } from "drizzle-orm";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/auth";
import { getAccountEntitlement, hasPaidAccess } from "@/lib/billing/entitlement";
import { db } from "@/lib/db/client";
import { articleTopics } from "@/lib/db/schema";
import { getOwnedSite } from "@/lib/dashboard/owned-site";
import { enqueueTopics } from "@/lib/topics/enqueue";
import { getCredentialSummary } from "@/lib/ai/credentials";
import { addManualTopic, latestTopicsRunId, setTopicIntent, setTopicStatus, topicsRunsSince } from "@/lib/topics/items";
import { TOPIC_PAGE, TOPIC_PAGE_MAX } from "@/lib/dashboard/topics";
import { INTENTS, isIntent, TOPIC_STATUSES, type Intent, type TopicStatus } from "@/lib/topics/types";

/** The articles tab's filters, kept across the redirect. Untrusted: unknown values are dropped. */
export interface ArticleFilters {
  intent?: string;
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
  const status = filters?.status;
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
async function requirePaidOwner(siteId: string, allowPaused = false): Promise<string> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(`/sites/${siteId}/articles`)}`);
  const site = await getOwnedSite(db, siteId, user.id);
  if (!site) notFound();
  if (!hasPaidAccess(await getAccountEntitlement(db, user))) redirect(`/sites/${siteId}/articles`);
  if (site.pausedAt && !allowPaused) redirect(`/sites/${siteId}/articles?q=paused`);
  return user.id;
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
  if (!(await setTopicStatus(db, siteId, id, status))) notFound();
  back(siteId, filters, q);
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

const field = (formData: FormData, name: string): string | undefined => {
  const v = formData.get(name);
  return typeof v === "string" ? v : undefined;
};

/**
 * Adds a topic typed by the owner (form fields `title`, `targetQuery`, `intent`; optional
 * `filterIntent` / `filterStatus` / `filterLimit` carry the tab's filters). An existing topic with the same query
 * is moved to accepted instead (`q=promoted`).
 */
export async function addTopic(siteId: string, formData: FormData): Promise<void> {
  await requirePaidOwner(siteId, true);
  const fd = formData instanceof FormData ? formData : new FormData();
  const filters: ArticleFilters = { intent: field(fd, "filterIntent"), status: field(fd, "filterStatus"), limit: /^\d+$/.test(field(fd, "filterLimit") ?? "") ? Number(field(fd, "filterLimit")) : undefined };
  const title = field(fd, "title");
  const targetQuery = field(fd, "targetQuery");
  const intent = field(fd, "intent");
  if (title === undefined || targetQuery === undefined || !isIntent(intent)) back(siteId, filters, "invalid");
  const res = await addManualTopic(db, siteId, { title, targetQuery, intent });
  if (!res.ok) back(siteId, filters, res.reason);
  back(siteId, filters, res.promoted ? "promoted" : "added");
}

/**
 * "Suggest more topics": one on-demand topics run, refused while one is queued or running and
 * after 3 topics runs in the last 24 hours. The idempotency key is the id of the newest topics run. No AI key: `q=no_key`.
 */
export async function suggestMore(siteId: string, filters?: ArticleFilters): Promise<void> {
  const userId = await requirePaidOwner(siteId);
  // A direct request without a key would enqueue a run that ends `no_key` and still use a daily slot.
  if (!(await getCredentialSummary(db, userId))) back(siteId, filters, "no_key");
  const runs = await topicsRunsSince(db, siteId, new Date(Date.now() - DAY_MS));
  if (runs.inFlight) back(siteId, filters, "running");
  if (runs.count >= SUGGEST_LIMIT) back(siteId, filters, "limit");
  let started = true;
  // The tab shows "suggesting" from this time until a topics run that started after it has finished.
  const since = Date.now();
  try {
    // Keyed on the newest topics run's id (the 24h count can fall as old runs leave the window).
    // The new run's row only exists once the task starts, so clicks before then share the key and
    // Trigger keeps a single run; once it finishes, the next click sees a new latest id.
    const latest = await latestTopicsRunId(db, siteId);
    await enqueueTopics(siteId, "manual", `topics:manual:${siteId}:${latest ?? "none"}`);
  } catch (err) {
    started = false;
    console.error("suggest topics hand-off failed:", err instanceof Error ? err.name : "unknown error");
  }
  if (started) back(siteId, filters, "suggesting", since);
  back(siteId, filters, "not_started");
}
