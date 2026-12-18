/**
 * "Run a full audit" on the owner's key (mode `paid`): what the confirm step shows (tokens and an
 * estimated cost; no confirmed price → tokens only) and the race-safe start.
 *
 * Never touches platform_spend_daily or free-audit claims: the run is created with
 * spend_reserved = false, and the hourly release and the stuck-run reaper only take free/beta or
 * reserved runs.
 */
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { getActiveKey, loadProviderConfig, monthlyTokensCommitted } from "@/lib/ai/credentials";
import { estimateCostUsd } from "@/lib/ai/prices";
import { BETA_SAMPLE_SIZE, estimateAuditTokenSplit } from "@/lib/audit/estimate";
import { PAID_AUDIT_TOKEN_BUDGET } from "@/lib/audit/paid";
import type { Db } from "@/lib/db/client";
import { runs, sites } from "@/lib/db/schema";
import { REAPED_NON_FREE_MESSAGE } from "@/lib/free-audit/reaper";

export interface FullAuditState {
  hasKey: boolean;
  /** The audit runs on HUI's free key (the owner has none of their own): it costs the owner nothing. */
  houseKey: boolean;
  /** An audit of this site (any mode) that is queued or running. */
  inProgress: { runId: string } | null;
  /** Expected tokens on the owner's key (the run's budget). */
  tokens: number;
  /** Estimated USD; null when the model's price is unknown (never 0 for unknown). */
  costUsd: number | null;
  /** This month's usage plus the estimate is over the owner's monthly cap. */
  overCap: boolean;
}

export type StartFullAudit = { kind: "started"; runId: string } | { kind: "no_key" | "in_progress" | "over_cap" };

/** The site's queued or running audit, any mode. */
export async function auditInProgress(db: Db, siteId: string): Promise<{ runId: string } | null> {
  const [row] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.siteId, siteId), eq(runs.type, "audit"), inArray(runs.status, ["queued", "running"])))
    .orderBy(desc(runs.startedAt))
    .limit(1);
  return row ? { runId: row.id } : null;
}

/**
 * The owner's key as the worker will see it: a stored key that can't be decrypted counts as no
 * key, so the page shows the no-key copy instead of starting a run that fails. The key itself
 * never leaves this function.
 */
async function credentialOf(db: Db, accountId: string, siteId: string): Promise<{ model: string; cap: number | null; house: boolean } | null> {
  let model: string;
  try {
    const cfg = await loadProviderConfig(db, accountId, "default", siteId);
    if (!cfg) return null;
    model = cfg.model;
  } catch {
    return null;
  }
  const key = await getActiveKey(db, accountId, siteId);
  return key ? { model, cap: key.cap, house: key.source === "house" } : null;
}

/** This month's usage plus in-flight paid runs' unspent budgets plus this audit's budget, over the cap. */
async function overCap(db: Db, accountId: string, cap: number | null, now: Date): Promise<boolean> {
  return cap !== null && (await monthlyTokensCommitted(db, accountId, now)) + PAID_AUDIT_TOKEN_BUDGET > cap;
}

export async function buildFullAuditState(db: Db, siteId: string, now: Date): Promise<FullAuditState> {
  const [site] = await db.select({ accountId: sites.accountId }).from(sites).where(eq(sites.id, siteId));
  if (!site) throw new Error("site not found");
  const [cred, inProgress] = await Promise.all([credentialOf(db, site.accountId, siteId), auditInProgress(db, siteId)]);
  const split = estimateAuditTokenSplit(BETA_SAMPLE_SIZE);
  return {
    hasKey: cred !== null,
    houseKey: cred?.house ?? false,
    inProgress,
    tokens: split.input + split.output,
    // On HUI's key the owner pays nothing: 0, not the model's list price.
    costUsd: cred ? (cred.house ? 0 : estimateCostUsd(cred.model, split.input, split.output)) : null,
    overCap: cred ? await overCap(db, site.accountId, cred.cap, now) : false,
  };
}

/**
 * Creates the paid audit run, or says why not. The checks and the insert share one transaction
 * under a per-account advisory lock, so two clicks (or two sites racing the monthly cap) cannot
 * both pass. `accountId` must already be checked as the site's owner.
 */
export async function startPaidAudit(db: Db, args: { siteId: string; accountId: string; now: Date }): Promise<StartFullAudit> {
  const { siteId, accountId, now } = args;
  return db.transaction(async (tx): Promise<StartFullAudit> => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`paid-audit:${accountId}`}))`);
    const t = tx as unknown as Db;
    const cred = await credentialOf(t, accountId, siteId);
    if (!cred) return { kind: "no_key" };
    if (await auditInProgress(t, siteId)) return { kind: "in_progress" };
    if (await overCap(t, accountId, cred.cap, now)) return { kind: "over_cap" };
    const [run] = await tx
      .insert(runs)
      // enqueued_at from the start: if the server dies before the hand-off, the reaper still finds
      // the row (it skips a NULL enqueued_at without a trigger run), retries it once, then fails it,
      // so it can't block the site's audits or hold its budget against the monthly cap for good.
      .values({ siteId, type: "audit", mode: "paid", status: "queued", tokenBudget: PAID_AUDIT_TOKEN_BUDGET, enqueuedAt: now })
      .returning({ id: runs.id });
    return { kind: "started", runId: run.id };
  });
}

/** A paid audit whose hand-off failed: fail it with fixed copy so it never blocks the site. Nothing ran. */
export async function failUnstartedAudit(db: Db, runId: string, now: Date): Promise<void> {
  await db
    .update(runs)
    .set({ status: "failed", error: REAPED_NON_FREE_MESSAGE, internalError: "hand-off failed", finishedAt: now })
    .where(and(eq(runs.id, runId), eq(runs.status, "queued"), isNull(runs.claimedBy)));
}
