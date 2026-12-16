/**
 * The owner's decisions on article topics (plan 6, Task 4). Every write is scoped by `siteId`: a
 * topic of another site matches nothing and the call returns false. `updated_at` has no automatic
 * update, so each write sets it.
 */
import { and, eq, gte, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { articleTopics, runs } from "@/lib/db/schema";
import { cleanTopicFields } from "./suggest";
import type { Intent, TopicStatus } from "./types";

const ONE_IMPROVE_PER_PAGE = "article_topics_one_improve_per_page_uq";

/** A Postgres unique violation of `constraint` (23505), looking through Drizzle's `cause` chain. */
function isUniqueViolation(err: unknown, constraint: string): boolean {
  for (let e: unknown = err, i = 0; e && typeof e === "object" && i < 5; e = (e as { cause?: unknown }).cause, i++) {
    const pg = e as { code?: string; constraint?: string; constraint_name?: string; detail?: string; message?: string };
    if (pg.code !== "23505") continue;
    const name = pg.constraint || pg.constraint_name;
    return name ? name === constraint : `${pg.message ?? ""}`.includes(constraint);
  }
  return false;
}

/** Whether another live (not rejected) improve topic of the site targets the page `targetKey`. */
async function pageTaken(db: Db, siteId: string, targetKey: string, exceptId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: articleTopics.id })
    .from(articleTopics)
    .where(
      and(
        eq(articleTopics.siteId, siteId),
        eq(articleTopics.kind, "improve"),
        eq(articleTopics.targetKey, targetKey),
        ne(articleTopics.status, "rejected"),
        ne(articleTopics.id, exceptId),
      ),
    )
    .limit(1);
  return row !== undefined;
}

export type SetTopicStatusResult = "ok" | "not_found" | "page_taken";

/**
 * Moves a topic to `status`. `decidedAt` is the decision time, or null when it goes back to `suggested`.
 * A rejected improve topic cannot come back while another live improve topic targets its page
 * (`page_taken`; the topic stays rejected): checked first, and the one-improve-per-page index is the backstop.
 */
export async function setTopicStatus(db: Db, siteId: string, topicId: string, status: TopicStatus, now = new Date()): Promise<SetTopicStatusResult> {
  const [current] = await db
    .select({ kind: articleTopics.kind, status: articleTopics.status, targetKey: articleTopics.targetKey })
    .from(articleTopics)
    .where(and(eq(articleTopics.id, topicId), eq(articleTopics.siteId, siteId)));
  if (!current) return "not_found";
  if (current.kind === "improve" && current.status === "rejected" && status !== "rejected" && current.targetKey !== null) {
    if (await pageTaken(db, siteId, current.targetKey, topicId)) return "page_taken";
  }
  try {
    const rows = await db
      .update(articleTopics)
      .set({ status, decidedAt: status === "suggested" ? null : now, updatedAt: now })
      .where(and(eq(articleTopics.id, topicId), eq(articleTopics.siteId, siteId)))
      .returning({ id: articleTopics.id });
    return rows.length > 0 ? "ok" : "not_found";
  } catch (err) {
    if (isUniqueViolation(err, ONE_IMPROVE_PER_PAGE)) return "page_taken";
    throw err;
  }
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

export type AddManualTopicResult =
  | { ok: true; id: string; promoted: boolean; improve?: true }
  | { ok: false; reason: "invalid" | "too_long" | "page_taken" };

/**
 * A topic typed by the owner, validated like the AI's (`cleanTopicFields`). It goes in `accepted`,
 * `source = manual`. When the site already has a topic for the same query (any status), that row
 * is moved to `accepted` with the owner's title, query and intent instead (`promoted`). That row
 * keeps its kind: a promoted improve topic says so (`improve: true`). A rejected improve topic
 * whose page another live improve topic now targets is left alone (`page_taken`).
 */
export async function addManualTopic(
  db: Db,
  siteId: string,
  input: { title: string; targetQuery: string; intent: Intent },
): Promise<AddManualTopicResult> {
  const clean = cleanTopicFields({ title: input.title, targetQuery: input.targetQuery, reason: "" });
  if (!clean.ok) return clean;
  const { title, targetQuery, queryKey } = clean.value;
  const [existing] = await db
    .select({ id: articleTopics.id, kind: articleTopics.kind, status: articleTopics.status, targetKey: articleTopics.targetKey })
    .from(articleTopics)
    .where(and(eq(articleTopics.siteId, siteId), eq(articleTopics.queryKey, queryKey)));
  if (existing && existing.kind === "improve" && existing.status === "rejected" && existing.targetKey !== null) {
    if (await pageTaken(db, siteId, existing.targetKey, existing.id)) return { ok: false, reason: "page_taken" };
  }
  const now = new Date();
  // One statement, so a concurrent insert of the same query cannot make this fail on the unique index.
  let row: { id: string; promoted: boolean; kind: string };
  try {
    [row] = await db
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
      .returning({ id: articleTopics.id, promoted: sql<boolean>`(xmax <> 0)`, kind: articleTopics.kind });
  } catch (err) {
    if (isUniqueViolation(err, ONE_IMPROVE_PER_PAGE)) return { ok: false, reason: "page_taken" };
    throw err;
  }
  const promoted = Boolean(row.promoted);
  return promoted && row.kind === "improve" ? { ok: true, id: row.id, promoted, improve: true } : { ok: true, id: row.id, promoted };
}

/**
 * The site's topics runs: whether one is queued or running, and how many count against the daily
 * limit since `since`: started at or after it, or still queued/running and reserved (enqueued) at
 * or after it. A run that failed before it ever started (hand-off failed, reaped) spent nothing and
 * does not count.
 */
export async function topicsRunsSince(db: Db, siteId: string, since: Date): Promise<{ inFlight: boolean; count: number }> {
  const active = inArray(runs.status, ["queued", "running"]);
  const [row] = await db
    .select({
      inFlight: sql<boolean>`bool_or(${active})`,
      count: sql<number>`count(*) filter (where ${or(gte(runs.startedAt, since), and(isNull(runs.startedAt), active, gte(runs.enqueuedAt, since)))})`.mapWith(Number),
    })
    .from(runs)
    .where(and(eq(runs.siteId, siteId), eq(runs.type, "topics")));
  return { inFlight: row?.inFlight === true, count: row?.count ?? 0 };
}
