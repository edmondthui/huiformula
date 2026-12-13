import { and, count, eq, gt, isNull } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { freeAuditClaims, runs, sites } from "@/lib/db/schema";
import { estimateAuditTokens, FREE_SAMPLE_SIZE } from "@/lib/audit/estimate";
import { InvalidUrlError, normalizeInputUrl } from "@/lib/crawl/url";
import { releaseSpend, reserveSpend, utcDay } from "./spend";

export type FreeAuditDecision =
  | { kind: "started"; runId: string }
  | { kind: "queued"; runId: string }
  | { kind: "denied"; reason: "email_unverified" | "domain_used" | "account_used" | "ip_limit" | "invalid_url" };

/**
 * Per-run token budget for a free audit: the derived worst case for one attempt of every step
 * (estimateAuditTokens), plus 1.5x headroom for a schema-failure retry. runAiStep checks each
 * call's estimate against what is left, so a run can never charge more than this.
 */
export const FREE_TOKEN_BUDGET = Math.round(estimateAuditTokens(FREE_SAMPLE_SIZE) * 1.5);
const IP_LIMIT = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Maps a Postgres unique violation (23505) to a denial reason, else null. Looks at the error and
 * its `cause` chain (Drizzle wraps driver errors; PGlite and node-postgres differ in shape).
 * The constraint / index name (`constraint`, `constraint_name`) decides when present; only
 * without one does it fall back to `detail` / `message`.
 */
export function mapUniqueViolation(err: unknown): "domain_used" | "account_used" | null {
  for (let e: unknown = err, i = 0; e && typeof e === "object" && i < 5; e = (e as { cause?: unknown }).cause, i++) {
    const pg = e as { code?: string; constraint?: string; constraint_name?: string; detail?: string; message?: string };
    if (pg.code !== "23505") continue;
    const name = pg.constraint || pg.constraint_name;
    const text = name ?? `${pg.detail ?? ""} ${pg.message ?? ""}`;
    return text.includes("user_id") ? "account_used" : "domain_used";
  }
  return null;
}

export async function requestFreeAudit(args: {
  db: Db;
  user: { id: string; emailVerified: boolean };
  rawUrl: string;
  ip: string;
  now: Date;
  dailyTokenCap: number;
  enqueue: (runId: string) => Promise<void>;
}): Promise<FreeAuditDecision> {
  const { db, user, rawUrl, ip, now, dailyTokenCap, enqueue } = args;
  if (!user.emailVerified) return { kind: "denied", reason: "email_unverified" };

  let target: ReturnType<typeof normalizeInputUrl>;
  try {
    target = normalizeInputUrl(rawUrl);
  } catch (err) {
    if (err instanceof InvalidUrlError) return { kind: "denied", reason: "invalid_url" };
    throw err;
  }

  const day = utcDay(now);
  type TxResult = { denied: "domain_used" | "account_used" | "ip_limit" } | { runId: string; reserved: boolean };
  let result: TxResult;
  try {
    result = await db.transaction(async (tx): Promise<TxResult> => {
      // Released claims (failed / no-evidence runs, R17) do not count for domain or account...
      const active = isNull(freeAuditClaims.releasedAt);
      const [domainClaim] = await tx
        .select({ id: freeAuditClaims.id })
        .from(freeAuditClaims)
        .where(and(eq(freeAuditClaims.domain, target.domain), active));
      if (domainClaim) return { denied: "domain_used" };
      const [userClaim] = await tx
        .select({ id: freeAuditClaims.id })
        .from(freeAuditClaims)
        .where(and(eq(freeAuditClaims.userId, user.id), active));
      if (userClaim) return { denied: "account_used" };
      // ...but every claim row, released or not, counts toward the per-IP daily limit.
      const since = new Date(now.getTime() - DAY_MS);
      const [{ n }] = await tx
        .select({ n: count() })
        .from(freeAuditClaims)
        .where(and(eq(freeAuditClaims.ip, ip), gt(freeAuditClaims.createdAt, since)));
      if (n >= IP_LIMIT) return { denied: "ip_limit" };

      const [site] = await tx
        .insert(sites)
        .values({ accountId: user.id, url: target.startUrl, domain: target.domain, createdAt: now })
        .returning({ id: sites.id });
      const [run] = await tx
        .insert(runs)
        .values({ siteId: site.id, type: "audit", mode: "free", status: "queued", tokenBudget: FREE_TOKEN_BUDGET })
        .returning({ id: runs.id });
      // The partial UNIQUE indexes on domain / user_id (active claims) are the real guarantee under concurrency.
      await tx.insert(freeAuditClaims).values({ userId: user.id, domain: target.domain, ip, runId: run.id, createdAt: now });

      const reserved = await reserveSpend(tx as unknown as Db, day, FREE_TOKEN_BUDGET, dailyTokenCap);
      if (reserved) await tx.update(runs).set({ spendReserved: true, spendDay: day }).where(eq(runs.id, run.id));
      return { runId: run.id, reserved };
    });
  } catch (err) {
    const reason = mapUniqueViolation(err);
    if (reason === null) throw err;
    return { kind: "denied", reason };
  }

  if ("denied" in result) return { kind: "denied", reason: result.denied };
  if (!result.reserved) return { kind: "queued", runId: result.runId };
  try {
    await enqueue(result.runId);
  } catch {
    // Could not hand off to the worker: give the budget back and leave the run for the hourly release.
    await db.transaction(async (tx) => {
      await tx.update(runs).set({ spendReserved: false, spendDay: null }).where(eq(runs.id, result.runId));
      await releaseSpend(tx as unknown as Db, day, FREE_TOKEN_BUDGET);
    });
    return { kind: "queued", runId: result.runId };
  }
  return { kind: "started", runId: result.runId };
}
