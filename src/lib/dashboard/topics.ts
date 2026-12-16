import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import { getCredentialSummary } from "@/lib/ai/credentials";
import type { Db } from "@/lib/db/client";
import type { ArticleStatus } from "@/lib/articles/types";
import { articleTopics, articles, gscConnections, gscWindows, runs, sites, type RunStatus } from "@/lib/db/schema";
import { samePageKey } from "@/lib/topics/page-kind";
import { isIntent, isTopicKind, queryKey, TOPIC_STATUSES, type Intent, type TopicKind, type TopicStatus } from "@/lib/topics/types";

export interface TopicFilters {
  intent?: Intent;
  kind?: TopicKind;
  status?: TopicStatus;
}

export interface TopicRowData {
  id: string;
  title: string;
  targetQuery: string;
  intent: Intent;
  kind: TopicKind;
  /** The page an improve topic rewrites. */
  targetUrl: string | null;
  /** The page a new topic supports (links to). */
  supportsUrl: string | null;
  /** Best current Google Search position of the target page for the topic's query; null when unknown. */
  position: number | null;
  reason: string;
  source: "ai" | "manual";
  status: TopicStatus;
  /** The topic's article, once one was started. */
  article: { id: string; status: ArticleStatus } | null;
}

export interface TopicsView {
  /** At most `limit` topics (see `loadTopicsView`). */
  topics: TopicRowData[];
  /** Whether more topics match than `topics` holds. */
  hasMore: boolean;
  /** The site's most recent topics run, or null when it never had one. */
  latestRun: { status: RunStatus; error: string | null } | null;
  hasKey: boolean;
  gscConnected: boolean;
  /** Topics per status, within the intent filter. */
  counts: Record<TopicStatus, number>;
}

const isStatus = (v: unknown): v is TopicStatus => typeof v === "string" && (TOPIC_STATUSES as readonly string[]).includes(v);

/** The tab's filters from the (untrusted) query string: unknown values are dropped. */
export function parseTopicFilters(query: { [key: string]: string | string[] | undefined }): TopicFilters {
  const out: TopicFilters = {};
  if (isIntent(query.intent)) out.intent = query.intent;
  if (isTopicKind(query.kind)) out.kind = query.kind;
  if (isStatus(query.status)) out.status = query.status;
  return out;
}

/** Topics shown per page, and the most a `limit` can ask for. */
export const TOPIC_PAGE = 100;
export const TOPIC_PAGE_MAX = 1000;

/**
 * How many topics to show from the (untrusted) `limit`: a plain integer, rounded down to whole pages
 * and clamped to 100..1000; anything else is 100.
 */
export function parseTopicLimit(query: { [key: string]: string | string[] | undefined }): number {
  const raw = query.limit;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return TOPIC_PAGE;
  const rounded = Math.floor(Number(raw) / TOPIC_PAGE) * TOPIC_PAGE;
  return Math.min(TOPIC_PAGE_MAX, Math.max(TOPIC_PAGE, rounded));
}

/** Without a status filter the list shows `suggested` then `accepted`; rejected topics only under their own filter. */
const DEFAULT_STATUSES: TopicStatus[] = ["suggested", "accepted"];
const STATUS_ORDER = sql`case ${articleTopics.status} when 'suggested' then 0 when 'accepted' then 1 else 2 end`;

/** The tab's data. Fetches one topic past `limit` to learn whether there are more; counts are whole. */
export async function loadTopicsView(db: Db, siteId: string, filters: TopicFilters, limit = TOPIC_PAGE): Promise<TopicsView> {
  const intentWhere = and(filters.intent ? eq(articleTopics.intent, filters.intent) : undefined, filters.kind ? eq(articleTopics.kind, filters.kind) : undefined);
  const statusWhere = filters.status ? eq(articleTopics.status, filters.status) : inArray(articleTopics.status, DEFAULT_STATUSES);

  const [topics, countRows, [latest], [gsc], [site]] = await Promise.all([
    db
      .select({
        id: articleTopics.id,
        title: articleTopics.title,
        targetQuery: articleTopics.targetQuery,
        intent: articleTopics.intent,
        kind: articleTopics.kind,
        targetUrl: articleTopics.targetUrl,
        supportsUrl: articleTopics.supportsUrl,
        queryKey: articleTopics.queryKey,
        reason: articleTopics.reason,
        source: articleTopics.source,
        status: articleTopics.status,
        articleId: articles.id,
        articleStatus: articles.status,
      })
      .from(articleTopics)
      .leftJoin(articles, eq(articles.topicId, articleTopics.id))
      .where(and(eq(articleTopics.siteId, siteId), statusWhere, intentWhere))
      .orderBy(STATUS_ORDER, desc(articleTopics.createdAt), desc(articleTopics.id))
      .limit(limit + 1),
    db
      .select({ status: articleTopics.status, n: count() })
      .from(articleTopics)
      .where(and(eq(articleTopics.siteId, siteId), intentWhere))
      .groupBy(articleTopics.status),
    // Topics runs are reserved `queued` at enqueue time (started_at null until the task claims them).
    db
      .select({ status: runs.status, error: runs.error })
      .from(runs)
      .where(and(eq(runs.siteId, siteId), eq(runs.type, "topics")))
      .orderBy(sql`coalesce(${runs.startedAt}, ${runs.enqueuedAt}) desc nulls last`, desc(runs.id))
      .limit(1),
    db
      .select({ id: gscConnections.id })
      .from(gscConnections)
      .where(and(eq(gscConnections.siteId, siteId), eq(gscConnections.status, "active")))
      .limit(1),
    db.select({ accountId: sites.accountId }).from(sites).where(eq(sites.id, siteId)),
  ]);

  // Only improve topics carry a page to look up, so skip the (large) rows read when none is shown.
  const [gscRows] = topics.some((t) => t.targetUrl)
    ? await db.select({ rows: gscWindows.rows }).from(gscWindows).where(and(eq(gscWindows.siteId, siteId), eq(gscWindows.window, "current"))).limit(1)
    : [];

  // Best (lowest) position per page+query across the current window's rows.
  const best = new Map<string, number>();
  for (const r of gscRows?.rows ?? []) {
    // Stored JSON from the API: skip a row without a string query/page or a finite position.
    if (!r || typeof r.query !== "string" || typeof r.page !== "string" || !Number.isFinite(r.position)) continue;
    const k = `${samePageKey(r.page)}\n${queryKey(r.query)}`;
    const cur = best.get(k);
    if (cur === undefined || r.position < cur) best.set(k, r.position);
  }

  const counts: Record<TopicStatus, number> = { suggested: 0, accepted: 0, rejected: 0 };
  for (const r of countRows) if (isStatus(r.status)) counts[r.status] = Number(r.n);

  return {
    topics: topics.slice(0, limit).map(({ articleId, articleStatus, queryKey: qk, ...t }) => ({
      ...t,
      position: t.targetUrl ? (best.get(`${samePageKey(t.targetUrl)}\n${qk}`) ?? null) : null,
      article: articleId !== null && articleStatus !== null ? { id: articleId, status: articleStatus } : null,
    })),
    hasMore: topics.length > limit,
    latestRun: latest ? { status: latest.status, error: latest.error } : null,
    hasKey: site ? (await getCredentialSummary(db, site.accountId)) !== null : false,
    gscConnected: Boolean(gsc),
    counts,
  };
}

const SUGGESTING_MAX_AGE_MS = 10 * 60 * 1000;
const SUGGESTING_MAX_AHEAD_MS = 60 * 1000;
/** A run may record a `started_at` slightly before the click's `since` (clock skew between hosts). */
const RUN_START_SLACK_MS = 5_000;

/**
 * The click time `suggestMore` put on its `q=suggesting` redirect (`since`, ms), when it is a plain
 * safe integer from the last 10 minutes and at most a minute ahead of `now`; else null. Untrusted.
 */
export function parseSuggestingSince(query: { [key: string]: string | string[] | undefined }, now = new Date()): Date | null {
  if (query.q !== "suggesting" || typeof query.since !== "string" || !/^\d{1,16}$/.test(query.since)) return null;
  const ms = Number(query.since);
  if (!Number.isSafeInteger(ms)) return null;
  const age = now.getTime() - ms;
  if (age > SUGGESTING_MAX_AGE_MS || age < -SUGGESTING_MAX_AHEAD_MS) return null;
  return new Date(ms);
}

/**
 * Whether a topics run of this site that started (or, never started, was reserved) at or after
 * `since` (less 5s) has succeeded or failed.
 */
export async function topicsRunFinishedSince(db: Db, siteId: string, since: Date): Promise<boolean> {
  const [row] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.siteId, siteId),
        eq(runs.type, "topics"),
        inArray(runs.status, ["succeeded", "failed"]),
        sql`coalesce(${runs.startedAt}, ${runs.enqueuedAt}) >= ${new Date(since.getTime() - RUN_START_SLACK_MS).toISOString()}`,
      ),
    )
    .limit(1);
  return Boolean(row);
}
