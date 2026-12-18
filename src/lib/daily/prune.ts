import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import { refreshStaleShopifyBilling } from "@/lib/billing/shopify-billing";
import { sweepEndedRemainders } from "@/lib/billing/shopify-remainder";
import { warnShopifyEnvOnce } from "@/lib/connectors/shopify-env";
import { safeFetch, type FetchLike } from "@/lib/crawl/safe-fetch";
import { refreshShopifyConnection, SHOPIFY_RECHECK_LIMIT } from "@/lib/connectors/shopify-installation";
import { keepShopifyTokensFresh } from "@/lib/connectors/shopify-tokens";
import type { Db } from "@/lib/db/client";
import {
  articles,
  connections,
  dailyReadouts,
  freeAuditClaims,
  gscDailyTotals,
  interviewMessages,
  pageChanges,
  pageSnapshots,
  runs,
  session,
  shopifyWebhookEvents,
  verification,
} from "@/lib/db/schema";

const BATCH = 5000;
const DAY_MS = 86_400_000;
const CHANGES_RETENTION_DAYS = 90;
const READOUTS_RETENTION_DAYS = 90;
/** Interview transcripts: 90 days after publishing; unfinished interviews: 90 days untouched. */
const TRANSCRIPT_RETENTION_DAYS = 90;
const GSC_TOTALS_RETENTION_DAYS = 480;
/** Free audit claims hold the requester's IP address: kept 12 months. */
const CLAIMS_RETENTION_DAYS = 365;
/** Handled Shopify webhook ids: Shopify retries a delivery for up to 48 hours, so 30 days is plenty. */
const WEBHOOK_EVENTS_RETENTION_DAYS = 30;

/**
 * Audit runs whose snapshots are kept: each site's 2 most recent audit runs, by when they started
 * (falling back to when they were handed off), whatever their status. Runs with neither timestamp
 * rank last, so a never-started run does not push a real one out of the keep set.
 */
const keptAuditRunIds = sql`SELECT id FROM (
  SELECT id, row_number() OVER (
    PARTITION BY site_id ORDER BY coalesce(started_at, enqueued_at) DESC NULLS LAST, id DESC
  ) AS rn FROM runs WHERE type = 'audit'
) ranked WHERE rn <= 2`;

/** Latest readout per site (never pruned, however old). */
const latestReadoutIds = sql`SELECT DISTINCT ON (site_id) id FROM daily_readouts ORDER BY site_id, created_at DESC, id DESC`;

/** An unfinished interview whose latest message (or, with none, its creation) is older than `cutoff`. */
const staleInterview = (cutoff: Date) =>
  and(
    eq(articles.status, "interviewing"),
    sql`coalesce((SELECT max(created_at) FROM interview_messages WHERE article_id = ${articles.id}), ${articles.createdAt}) < ${cutoff.toISOString()}::timestamptz`,
  );

/**
 * Deletes the given unfinished interviews with their article rows, in one transaction. Each id is
 * re-checked there (still `interviewing`, still stale) with its row locked, so one that moved on
 * since it was picked (Write it now, a new message) is kept. Same order as deleteArticle in
 * lib/articles/items.ts: clear the run links, then messages, then the row. Returns how many went.
 */
export async function deleteStaleInterviews(db: Db, candidateIds: string[], cutoff: Date): Promise<number> {
  if (candidateIds.length === 0) return 0;
  return db.transaction(async (tx) => {
    const locked = await tx
      .select({ id: articles.id })
      .from(articles)
      .where(and(inArray(articles.id, candidateIds), staleInterview(cutoff)))
      .for("update");
    if (locked.length === 0) return 0;
    const ids = locked.map((a) => a.id);
    await tx.update(runs).set({ articleId: null }).where(inArray(runs.articleId, ids));
    await tx.update(articles).set({ runId: null }).where(inArray(articles.id, ids));
    await tx.delete(interviewMessages).where(inArray(interviewMessages.articleId, ids));
    await tx.delete(articles).where(inArray(articles.id, ids));
    return ids.length;
  });
}

/** Runs `deleteBatch` until it removes nothing; returns the total rows removed. */
async function untilEmpty(deleteBatch: () => Promise<number>): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await deleteBatch();
    if (n === 0) return total;
    total += n;
  }
}

/**
 * Data retention, the main database-cost lever. Deletes (in batches of 5,000 rows per statement):
 * snapshots of audit runs other than each site's latest 2 (only pipeline.ts writes them, nothing
 * reads them), page changes and daily readouts older than 90 days (keeping each site's latest
 * readout), Search Console daily totals older than 480 days, free audit claims older than 12 months,
 * Better Auth sessions and verification tokens that have expired, interview transcripts of articles
 * published more than 90 days ago (the article row stays), unfinished interviews untouched for
 * 90 days (deleted with their article row, which frees the topic), and handled Shopify webhook ids
 * older than 30 days. Database only: the Shopify calls are `shopifyDaily`'s.
 */
export async function pruneSiteData(
  db: Db,
  now: Date,
): Promise<{
  snapshots: number;
  changes: number;
  readouts: number;
  claims: number;
  sessions: number;
  verifications: number;
  transcripts: number;
  interviews: number;
  webhookEvents: number;
}> {
  const cutoff = (days: number) => new Date(now.getTime() - days * DAY_MS);

  const snapshots = await untilEmpty(async () => {
    const rows = await db
      .delete(pageSnapshots)
      .where(
        inArray(
          pageSnapshots.id,
          db
            .select({ id: pageSnapshots.id })
            .from(pageSnapshots)
            .where(
              and(
                sql`${pageSnapshots.runId} IN (SELECT id FROM runs WHERE type = 'audit')`,
                sql`${pageSnapshots.runId} NOT IN (${keptAuditRunIds})`,
              ),
            )
            .limit(BATCH),
        ),
      )
      .returning({ id: pageSnapshots.id });
    return rows.length;
  });

  const changesCutoff = cutoff(CHANGES_RETENTION_DAYS);
  const changes = await untilEmpty(async () => {
    const rows = await db
      .delete(pageChanges)
      .where(inArray(pageChanges.id, db.select({ id: pageChanges.id }).from(pageChanges).where(lt(pageChanges.createdAt, changesCutoff)).limit(BATCH)))
      .returning({ id: pageChanges.id });
    return rows.length;
  });

  const readoutsCutoff = cutoff(READOUTS_RETENTION_DAYS);
  const readouts = await untilEmpty(async () => {
    const rows = await db
      .delete(dailyReadouts)
      .where(
        inArray(
          dailyReadouts.id,
          db
            .select({ id: dailyReadouts.id })
            .from(dailyReadouts)
            .where(and(lt(dailyReadouts.createdAt, readoutsCutoff), sql`${dailyReadouts.id} NOT IN (${latestReadoutIds})`))
            .limit(BATCH),
        ),
      )
      .returning({ id: dailyReadouts.id });
    return rows.length;
  });

  const totalsCutoff = cutoff(GSC_TOTALS_RETENTION_DAYS).toISOString().slice(0, 10);
  await untilEmpty(async () => {
    const rows = await db
      .delete(gscDailyTotals)
      .where(inArray(gscDailyTotals.id, db.select({ id: gscDailyTotals.id }).from(gscDailyTotals).where(lt(gscDailyTotals.date, totalsCutoff)).limit(BATCH)))
      .returning({ id: gscDailyTotals.id });
    return rows.length;
  });

  const claimsCutoff = cutoff(CLAIMS_RETENTION_DAYS);
  const claims = await untilEmpty(async () => {
    const rows = await db
      .delete(freeAuditClaims)
      .where(inArray(freeAuditClaims.id, db.select({ id: freeAuditClaims.id }).from(freeAuditClaims).where(lt(freeAuditClaims.createdAt, claimsCutoff)).limit(BATCH)))
      .returning({ id: freeAuditClaims.id });
    return rows.length;
  });

  const sessions = await untilEmpty(async () => {
    const rows = await db
      .delete(session)
      .where(inArray(session.id, db.select({ id: session.id }).from(session).where(lt(session.expiresAt, now)).limit(BATCH)))
      .returning({ id: session.id });
    return rows.length;
  });

  const verifications = await untilEmpty(async () => {
    const rows = await db
      .delete(verification)
      .where(inArray(verification.id, db.select({ id: verification.id }).from(verification).where(lt(verification.expiresAt, now)).limit(BATCH)))
      .returning({ id: verification.id });
    return rows.length;
  });

  const transcriptsCutoff = cutoff(TRANSCRIPT_RETENTION_DAYS);
  const transcripts = await untilEmpty(async () => {
    const rows = await db
      .delete(interviewMessages)
      .where(
        inArray(
          interviewMessages.id,
          db
            .select({ id: interviewMessages.id })
            .from(interviewMessages)
            .where(
              sql`${interviewMessages.articleId} IN (SELECT id FROM articles WHERE status = 'published' AND updated_at < ${transcriptsCutoff.toISOString()}::timestamptz)`,
            )
            .limit(BATCH),
        ),
      )
      .returning({ id: interviewMessages.id });
    return rows.length;
  });

  let interviews = 0;
  for (;;) {
    const stale = await db.select({ id: articles.id }).from(articles).where(staleInterview(transcriptsCutoff)).limit(500);
    if (stale.length === 0) break;
    const deleted = await deleteStaleInterviews(db, stale.map((a) => a.id), transcriptsCutoff);
    interviews += deleted;
    // Every picked one moved on in the meantime: leave the rest for the next prune.
    if (deleted === 0) break;
  }

  const webhookCutoff = cutoff(WEBHOOK_EVENTS_RETENTION_DAYS);
  const webhookEvents = await untilEmpty(async () => {
    const rows = await db
      .delete(shopifyWebhookEvents)
      .where(
        inArray(
          shopifyWebhookEvents.id,
          db.select({ id: shopifyWebhookEvents.id }).from(shopifyWebhookEvents).where(lt(shopifyWebhookEvents.receivedAt, webhookCutoff)).limit(BATCH),
        ),
      )
      .returning({ id: shopifyWebhookEvents.id });
    return rows.length;
  });

  return { snapshots, changes, readouts, claims, sessions, verifications, transcripts, interviews, webhookEvents };
}

/**
 * The daily Shopify upkeep, run by the prune task after `pruneSiteData`: first ends the plan
 * remainders whose end has passed and re-applies those accounts' site limits
 * (`sweepEndedRemainders`, database only), then refreshes tokens whose
 * refresh token ends within 30 days (`keepShopifyTokensFresh`), then re-checks active Shopify
 * connections, least recently checked first and at most `SHOPIFY_RECHECK_LIMIT` per run (the
 * worker's daily Admin API call), then re-reads from the Admin API the charge of each store whose plan answer
 * is older than six hours (`refreshStaleShopifyBilling`). One store's failure never stops the
 * rest; logs carry an error's name only.
 */
export async function shopifyDaily(
  db: Db,
  now: Date,
  fetch: FetchLike = safeFetch,
): Promise<{ remaindersEnded: number; refreshed: number; failed: number; checked: number; billingChecked: number; billingFailed: number }> {
  warnShopifyEnvOnce(process.env, "worker");
  let remaindersEnded = 0;
  try {
    remaindersEnded = (await sweepEndedRemainders(db, now)).ended;
  } catch (err) {
    console.error(`shopify remainder sweep failed: ${err instanceof Error ? err.name : "unknown error"}`);
  }
  const { refreshed, failed } = await keepShopifyTokensFresh(db, now, fetch);
  const due = await db
    .select({ siteId: connections.siteId })
    .from(connections)
    .where(and(eq(connections.platform, "shopify"), eq(connections.status, "active")))
    .orderBy(sql`${connections.lastCheckedAt} asc nulls first`, asc(connections.siteId))
    .limit(SHOPIFY_RECHECK_LIMIT);
  let checked = 0;
  for (const { siteId } of due) {
    try {
      await refreshShopifyConnection(db, siteId, fetch, now);
      checked += 1;
    } catch (err) {
      console.error(`shopify daily check failed: ${err instanceof Error ? err.name : "unknown error"}`);
    }
  }
  const billing = await refreshStaleShopifyBilling(db, now, fetch);
  return { remaindersEnded, refreshed, failed, checked, billingChecked: billing.checked, billingFailed: billing.failed };
}
