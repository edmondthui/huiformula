import { createHash } from "node:crypto";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { rateLimitEvents } from "@/lib/db/schema";

export interface RateLimit {
  windowMs: number;
  max: number;
}

/**
 * DB-backed sliding-window limiter shared by every serverless instance. Records one event and
 * returns true when the subject is under every limit; returns false (recording nothing) otherwise.
 * The subject key is stored as a SHA-256, so IPs and emails never land in this table.
 */
export async function consumeRateLimit(
  db: Db,
  args: { bucket: string; key: string; limits: RateLimit[]; now?: Date },
): Promise<boolean> {
  const { bucket, limits } = args;
  const now = args.now ?? new Date();
  const key = createHash("sha256").update(args.key).digest("hex");
  const longest = Math.max(...limits.map((l) => l.windowMs));

  return db.transaction(async (tx) => {
    // Serialize check-then-insert per subject so concurrent requests can't all slip under the limit.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${bucket}:${key}`}))`);
    for (const limit of limits) {
      const since = new Date(now.getTime() - limit.windowMs);
      const [{ n }] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(rateLimitEvents)
        .where(and(eq(rateLimitEvents.bucket, bucket), eq(rateLimitEvents.key, key), gt(rateLimitEvents.createdAt, since)));
      if (n >= limit.max) return false;
    }
    await tx.insert(rateLimitEvents).values({ bucket, key, createdAt: now });
    // Opportunistic cleanup: nothing older than the longest window can affect a decision.
    await tx
      .delete(rateLimitEvents)
      .where(and(eq(rateLimitEvents.bucket, bucket), lt(rateLimitEvents.createdAt, new Date(now.getTime() - longest))));
    return true;
  });
}
