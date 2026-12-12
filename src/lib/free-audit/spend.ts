import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { platformSpendDaily } from "@/lib/db/schema";

/** UTC calendar day, the key of platformSpendDaily. */
export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Atomically reserves `tokens` against today's global cap. Race-safe: a single upsert whose
 * conflict branch only applies while the total stays within the cap. Returns whether reserved.
 * Accepts a transaction or the db.
 */
export async function reserveSpend(db: Db, day: string, tokens: number, cap: number): Promise<boolean> {
  if (tokens > cap) return false;
  const rows = await db
    .insert(platformSpendDaily)
    .values({ day, tokens })
    .onConflictDoUpdate({
      target: platformSpendDaily.day,
      set: { tokens: sql`${platformSpendDaily.tokens} + ${tokens}` },
      setWhere: sql`${platformSpendDaily.tokens} + ${tokens} <= ${cap}`,
    })
    .returning({ day: platformSpendDaily.day });
  return rows.length > 0;
}

/** Gives a reservation back (e.g. the enqueue failed). Never goes below zero. */
export async function releaseSpend(db: Db, day: string, tokens: number): Promise<void> {
  await db
    .update(platformSpendDaily)
    .set({ tokens: sql`greatest(${platformSpendDaily.tokens} - ${tokens}, 0)` })
    .where(and(eq(platformSpendDaily.day, day)));
}
