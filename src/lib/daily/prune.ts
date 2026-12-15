import { and, inArray, lt, sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { dailyReadouts, freeAuditClaims, gscDailyTotals, pageChanges, pageSnapshots, session, verification } from "@/lib/db/schema";

const BATCH = 5000;
const DAY_MS = 86_400_000;
const CHANGES_RETENTION_DAYS = 90;
const READOUTS_RETENTION_DAYS = 90;
const GSC_TOTALS_RETENTION_DAYS = 480;
/** Free audit claims hold the requester's IP address: kept 12 months. */
const CLAIMS_RETENTION_DAYS = 365;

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
 * and Better Auth sessions and verification tokens that have expired.
 */
export async function pruneSiteData(
  db: Db,
  now: Date,
): Promise<{ snapshots: number; changes: number; readouts: number; claims: number; sessions: number; verifications: number }> {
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

  return { snapshots, changes, readouts, claims, sessions, verifications };
}
