/**
 * The owner's decisions on article topics (plan 6, Task 4). Every write is scoped by `siteId`: a
 * topic of another site matches nothing and the call returns false. `updated_at` has no automatic
 * update, so each write sets it.
 */
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { articleTopics, runs } from "@/lib/db/schema";
import { cleanTopicFields } from "./suggest";
import type { Intent, TopicStatus } from "./types";

/** Moves a topic to `status`. `decidedAt` is the decision time, or null when it goes back to `suggested`. */
export async function setTopicStatus(db: Db, siteId: string, topicId: string, status: TopicStatus, now = new Date()): Promise<boolean> {
  const rows = await db
    .update(articleTopics)
    .set({ status, decidedAt: status === "suggested" ? null : now, updatedAt: now })
    .where(and(eq(articleTopics.id, topicId), eq(articleTopics.siteId, siteId)))
    .returning({ id: articleTopics.id });
  return rows.length > 0;
}

/** The owner's intent tag; marks the AI's tag as overridden. */
export async function setTopicIntent(db: Db, siteId: string, topicId: string, intent: Intent): Promise<boolean> {
  const rows = await db
    .update(articleTopics)
    .set({ intent, intentEdited: true, updatedAt: new Date() })
    .where(and(eq(articleTopics.id, topicId), eq(articleTopics.siteId, siteId)))
    .returning({ id: articleTopics.id });
  return rows.length > 0;
}

export type AddManualTopicResult = { ok: true; id: string; promoted: boolean } | { ok: false; reason: "invalid" | "too_long" };

/**
 * A topic typed by the owner, validated like the AI's (`cleanTopicFields`). It goes in `accepted`,
 * `source = manual`. When the site already has a topic for the same query (any status), that row
 * is moved to `accepted` with the owner's title, query and intent instead (`promoted`).
 */
export async function addManualTopic(
  db: Db,
  siteId: string,
  input: { title: string; targetQuery: string; intent: Intent },
): Promise<AddManualTopicResult> {
  const clean = cleanTopicFields({ title: input.title, targetQuery: input.targetQuery, reason: "" });
  if (!clean.ok) return clean;
  const { title, targetQuery, queryKey } = clean.value;
  const now = new Date();
  // One statement, so a concurrent insert of the same query cannot make this fail on the unique index.
  const [row] = await db
    .insert(articleTopics)
    .values({
      siteId,
      title,
      targetQuery,
      queryKey,
      intent: input.intent,
      reason: "",
      source: "manual",
      status: "accepted",
      decidedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [articleTopics.siteId, articleTopics.queryKey],
      set: { title, targetQuery, intent: input.intent, intentEdited: true, status: "accepted", decidedAt: now, updatedAt: now },
    })
    // xmax is 0 only for a freshly inserted row (Postgres): a non-zero value means the conflict update ran.
    .returning({ id: articleTopics.id, promoted: sql<boolean>`(xmax <> 0)` });
  return { ok: true, id: row.id, promoted: Boolean(row.promoted) };
}

/**
 * The site's topics runs: whether one is queued or running, and how many started at or after
 * `since` (any status). Topics runs get their row when the task starts, with `started_at` set.
 */
export async function topicsRunsSince(db: Db, siteId: string, since: Date): Promise<{ inFlight: boolean; count: number }> {
  const [row] = await db
    .select({
      inFlight: sql<boolean>`bool_or(${inArray(runs.status, ["queued", "running"])})`,
      count: sql<number>`count(*) filter (where ${gte(runs.startedAt, since)})`.mapWith(Number),
    })
    .from(runs)
    .where(and(eq(runs.siteId, siteId), eq(runs.type, "topics")));
  return { inFlight: row?.inFlight === true, count: row?.count ?? 0 };
}

/** The id of the site's most recent topics run (any status; newest `started_at`, nulls last), or null. */
export async function latestTopicsRunId(db: Db, siteId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.siteId, siteId), eq(runs.type, "topics")))
    .orderBy(sql`${runs.startedAt} desc nulls last, ${runs.id} desc`)
    .limit(1);
  return row?.id ?? null;
}
