import { and, count, eq, sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { runs, sites } from "@/lib/db/schema";
import { isBetaUser } from "@/lib/beta";
import { BETA_MAX_SITES } from "@/lib/billing/plans";
import { BETA_SAMPLE_SIZE, estimateAuditTokens } from "@/lib/audit/estimate";
import { InvalidUrlError, normalizeInputUrl } from "@/lib/crawl/url";
import { releaseSpend, reserveSpend, utcDay } from "@/lib/free-audit/spend";

/** Same shape as FREE_TOKEN_BUDGET: worst case for one attempt of every step on 8 sample pages, plus 1.5x for a schema retry. */
export const BETA_TOKEN_BUDGET = Math.round(estimateAuditTokens(BETA_SAMPLE_SIZE) * 1.5);

export { BETA_MAX_SITES } from "@/lib/billing/plans";

export type AddSiteDecision =
  | { kind: "started"; siteId: string; runId: string }
  | { kind: "queued"; siteId: string; runId: string }
  | {
      kind: "denied";
      reason: "not_beta" | "email_unverified" | "invalid_url" | "site_limit" | "already_added";
      siteId?: string;
    };

/**
 * Beta "Add a site": creates the site and its first audit run (mode 'beta', HUI's own key) in one
 * transaction, reserving the run's budget against the platform daily cap. Over the cap the run is
 * left queued for the hourly release. Enqueue happens after commit; if it fails the reservation is
 * given back and the run waits for the hourly release. No free-audit claim row.
 * Beta membership comes from HUI_BETA_EMAILS (isBetaUser).
 */
export async function addBetaSite(args: {
  db: Db;
  user: { id: string; email: string; emailVerified: boolean };
  rawUrl: string;
  now: Date;
  dailyTokenCap: number;
  enqueue: (runId: string) => Promise<void>;
}): Promise<AddSiteDecision> {
  const { db, user, rawUrl, now, dailyTokenCap, enqueue } = args;
  if (!user.emailVerified) return { kind: "denied", reason: "email_unverified" };
  if (!isBetaUser(user.email)) return { kind: "denied", reason: "not_beta" };

  let target: ReturnType<typeof normalizeInputUrl>;
  try {
    target = normalizeInputUrl(rawUrl);
  } catch (err) {
    if (err instanceof InvalidUrlError) return { kind: "denied", reason: "invalid_url" };
    throw err;
  }

  const day = utcDay(now);
  type TxResult = { denied: "site_limit" | "already_added"; siteId?: string } | { siteId: string; runId: string; reserved: boolean };
  const result = await db.transaction(async (tx): Promise<TxResult> => {
    // Serialise one account's adds so the limit and duplicate checks cannot be raced past.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`add-site:${user.id}`}))`);
    const [existing] = await tx
      .select({ id: sites.id })
      .from(sites)
      .where(and(eq(sites.accountId, user.id), eq(sites.domain, target.domain)));
    if (existing) return { denied: "already_added", siteId: existing.id };
    const [{ n }] = await tx.select({ n: count() }).from(sites).where(eq(sites.accountId, user.id));
    if (n >= BETA_MAX_SITES) return { denied: "site_limit" };

    const [site] = await tx
      .insert(sites)
      .values({ accountId: user.id, url: target.startUrl, domain: target.domain, createdAt: now })
      .returning({ id: sites.id });
    const [run] = await tx
      .insert(runs)
      .values({ siteId: site.id, type: "audit", mode: "beta", status: "queued", tokenBudget: BETA_TOKEN_BUDGET })
      .returning({ id: runs.id });
    const reserved = await reserveSpend(tx as unknown as Db, day, BETA_TOKEN_BUDGET, dailyTokenCap);
    if (reserved) await tx.update(runs).set({ spendReserved: true, spendDay: day }).where(eq(runs.id, run.id));
    return { siteId: site.id, runId: run.id, reserved };
  });

  if ("denied" in result) {
    return result.siteId
      ? { kind: "denied", reason: result.denied, siteId: result.siteId }
      : { kind: "denied", reason: result.denied };
  }
  const { siteId, runId } = result;
  if (!result.reserved) return { kind: "queued", siteId, runId };
  try {
    await enqueue(runId);
  } catch {
    await db.transaction(async (tx) => {
      await tx.update(runs).set({ spendReserved: false, spendDay: null }).where(eq(runs.id, runId));
      await releaseSpend(tx as unknown as Db, day, BETA_TOKEN_BUDGET);
    });
    return { kind: "queued", siteId, runId };
  }
  return { kind: "started", siteId, runId };
}
