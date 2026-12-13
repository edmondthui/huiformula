import { and, asc, eq } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { freeAuditClaims, runs } from "@/lib/db/schema";
import { releaseSpend, reserveSpend, utcDay } from "./spend";

/**
 * Starts queued free audits oldest-first while today's cap allows. Returns the started run ids.
 * Safe to run concurrently: each run is claimed by flipping spendReserved in the same
 * transaction as the race-safe reservation.
 */
export async function releaseQueuedFreeAudits(args: {
  db: Db;
  now: Date;
  dailyTokenCap: number;
  enqueue: (runId: string) => Promise<void>;
}): Promise<string[]> {
  const { db, now, dailyTokenCap, enqueue } = args;
  const day = utcDay(now);
  const waiting = await db
    .select({ id: runs.id, budget: runs.tokenBudget })
    .from(runs)
    .innerJoin(freeAuditClaims, eq(freeAuditClaims.runId, runs.id))
    .where(and(eq(runs.mode, "free"), eq(runs.status, "queued"), eq(runs.spendReserved, false)))
    .orderBy(asc(freeAuditClaims.createdAt));

  const started: string[] = [];
  for (const run of waiting) {
    const took = await db.transaction(async (tx) => {
      const flipped = await tx
        .update(runs)
        .set({ spendReserved: true, spendDay: day })
        .where(and(eq(runs.id, run.id), eq(runs.status, "queued"), eq(runs.spendReserved, false)))
        .returning({ id: runs.id });
      if (flipped.length === 0) return false; // another pass took it
      if (await reserveSpend(tx as unknown as Db, day, run.budget, dailyTokenCap)) return true;
      tx.rollback();
      return false;
    }).catch(() => false);
    if (!took) {
      // Cap reached (FIFO: do not skip ahead to a smaller run) or lost a race.
      const [still] = await db.select({ r: runs.spendReserved }).from(runs).where(eq(runs.id, run.id));
      if (still && !still.r) break;
      continue;
    }
    try {
      await enqueue(run.id);
      started.push(run.id);
    } catch {
      await db.transaction(async (tx) => {
        await tx.update(runs).set({ spendReserved: false, spendDay: null }).where(eq(runs.id, run.id));
        await releaseSpend(tx as unknown as Db, day, run.budget);
      });
      break; // the queue backend is unhappy; retry next hour
    }
  }
  return started;
}
