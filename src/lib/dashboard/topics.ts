import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import { getCredentialSummary } from "@/lib/ai/credentials";
import type { Db } from "@/lib/db/client";
import { articleTopics, gscConnections, runs, sites, type RunStatus } from "@/lib/db/schema";
import { isIntent, TOPIC_STATUSES, type Intent, type TopicStatus } from "@/lib/topics/types";

export interface TopicFilters {
  intent?: Intent;
  status?: TopicStatus;
}

export interface TopicRowData {
  id: string;
  title: string;
  targetQuery: string;
  intent: Intent;
  reason: string;
  source: "ai" | "manual";
  status: TopicStatus;
}

export interface TopicsView {
  topics: TopicRowData[];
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
  if (isStatus(query.status)) out.status = query.status;
  return out;
}

/** Without a status filter the list shows `suggested` then `accepted`; rejected topics only under their own filter. */
const DEFAULT_STATUSES: TopicStatus[] = ["suggested", "accepted"];
const STATUS_ORDER = sql`case ${articleTopics.status} when 'suggested' then 0 when 'accepted' then 1 else 2 end`;

export async function loadTopicsView(db: Db, siteId: string, filters: TopicFilters): Promise<TopicsView> {
  const intentWhere = filters.intent ? eq(articleTopics.intent, filters.intent) : undefined;
  const statusWhere = filters.status ? eq(articleTopics.status, filters.status) : inArray(articleTopics.status, DEFAULT_STATUSES);

  const [topics, countRows, [latest], [gsc], [site]] = await Promise.all([
    db
      .select({
        id: articleTopics.id,
        title: articleTopics.title,
        targetQuery: articleTopics.targetQuery,
        intent: articleTopics.intent,
        reason: articleTopics.reason,
        source: articleTopics.source,
        status: articleTopics.status,
      })
      .from(articleTopics)
      .where(and(eq(articleTopics.siteId, siteId), statusWhere, intentWhere))
      .orderBy(STATUS_ORDER, desc(articleTopics.createdAt), desc(articleTopics.id)),
    db
      .select({ status: articleTopics.status, n: count() })
      .from(articleTopics)
      .where(and(eq(articleTopics.siteId, siteId), intentWhere))
      .groupBy(articleTopics.status),
    // Topics runs get their row when the task starts, with started_at set.
    db
      .select({ status: runs.status, error: runs.error })
      .from(runs)
      .where(and(eq(runs.siteId, siteId), eq(runs.type, "topics")))
      .orderBy(sql`${runs.startedAt} desc nulls last`, desc(runs.id))
      .limit(1),
    db
      .select({ id: gscConnections.id })
      .from(gscConnections)
      .where(and(eq(gscConnections.siteId, siteId), eq(gscConnections.status, "active")))
      .limit(1),
    db.select({ accountId: sites.accountId }).from(sites).where(eq(sites.id, siteId)),
  ]);

  const counts: Record<TopicStatus, number> = { suggested: 0, accepted: 0, rejected: 0 };
  for (const r of countRows) if (isStatus(r.status)) counts[r.status] = Number(r.n);

  return {
    topics,
    latestRun: latest ? { status: latest.status, error: latest.error } : null,
    hasKey: site ? (await getCredentialSummary(db, site.accountId)) !== null : false,
    gscConnected: Boolean(gsc),
    counts,
  };
}
