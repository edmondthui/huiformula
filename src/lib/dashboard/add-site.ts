import { and, count, eq, sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { runs, sites } from "@/lib/db/schema";
import { getAccountEntitlement } from "@/lib/billing/entitlement";
import { PLANS } from "@/lib/billing/plans";
import { siteLockKey } from "@/lib/billing/site-limit";
import { BETA_SAMPLE_SIZE, estimateAuditTokens } from "@/lib/audit/estimate";
import { InvalidUrlError, normalizeInputUrl } from "@/lib/crawl/url";
import { releaseSpend, reserveSpend, utcDay } from "@/lib/free-audit/spend";

/** Same shape as FREE_TOKEN_BUDGET: worst case for one attempt of every step on 8 sample pages, plus 1.5x for a schema retry. */
export const BETA_TOKEN_BUDGET = Math.round(estimateAuditTokens(BETA_SAMPLE_SIZE) * 1.5);

export { BETA_MAX_SITES } from "@/lib/billing/plans";

export type AddSiteDecision =
  | { kind: "started"; siteId: string; runId: string }
  | { kind: "queued"; siteId: string; runId: string }
  | { kind: "denied"; reason: "no_plan" | "email_unverified" | "invalid_url" | "already_added" | "confirm_extra_site"; siteId?: string }
  /** `limit` is the plan's site count, for "Your plan includes N sites." */
  | { kind: "denied"; reason: "site_limit"; limit: number };

export type AddSiteReason = Extract<AddSiteDecision, { kind: "denied" }>["reason"];

/** A refused add, as the add-site form shows it. `url` is echoed back for confirm_extra_site. */
export type AddSiteNotice = { reason: AddSiteReason; siteId?: string; limit?: number; url?: string };

/**
 * "Add a site": creates the site and its first audit run (mode 'beta', HUI's own key, until BYOK
 * audits arrive) in one transaction, reserving the run's budget against the platform daily cap.
 * Over the cap the run is left queued for the hourly release. Enqueue happens after commit; if it
 * fails the reservation is given back and the run waits for the hourly release. No free-audit claim row.
 *
 * Access comes from the account's entitlement (subscription or beta). The plan's limit counts ALL
 * the account's sites, paused or not, under the per-account lock enforceSiteLimit also takes:
 * enforceSiteLimit keeps the oldest N sites active (paused ones included), and a new site is the
 * newest, so it stays active only if the account has fewer than N sites. A site accepted here is
 * never paused by the next enforceSiteLimit run on the same plan. Agency has no cap but
 * each site past the 10 included is billed: the owner must confirm (`confirmExtraSite`), and after
 * commit `syncExtraSites` updates the Stripe quantity. A failed sync is logged and the site stays;
 * the nightly sweep repairs the quantity.
 */
export async function addSite(args: {
  db: Db;
  user: { id: string; email: string; emailVerified: boolean };
  rawUrl: string;
  now: Date;
  dailyTokenCap: number;
  enqueue: (runId: string) => Promise<void>;
  /** The owner accepted the extra-site charge (Agency at 10+ sites). */
  confirmExtraSite?: boolean;
  /** Sets the Agency extra-site quantity in Stripe after a committed add. */
  syncExtraSites?: (accountId: string) => Promise<void>;
}): Promise<AddSiteDecision> {
  const { db, user, rawUrl, now, dailyTokenCap, enqueue, confirmExtraSite = false, syncExtraSites } = args;
  if (!user.emailVerified) return { kind: "denied", reason: "email_unverified" };
  if ((await getAccountEntitlement(db, user)).source === "none") return { kind: "denied", reason: "no_plan" };

  let target: ReturnType<typeof normalizeInputUrl>;
  try {
    target = normalizeInputUrl(rawUrl);
  } catch (err) {
    if (err instanceof InvalidUrlError) return { kind: "denied", reason: "invalid_url" };
    throw err;
  }

  const day = utcDay(now);
  type TxResult =
    | { denied: Extract<AddSiteDecision, { kind: "denied" }> }
    | { siteId: string; runId: string; reserved: boolean; billedExtra: boolean };
  const result = await db.transaction(async (tx): Promise<TxResult> => {
    // Serialise one account's adds (and enforceSiteLimit) so the limit and duplicate checks cannot be raced past.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${siteLockKey(user.id)}))`);
    // Re-read under the lock: a webhook may have changed the plan since the check above.
    const entitlement = await getAccountEntitlement(tx as unknown as Db, user);
    if (entitlement.source === "none") return { denied: { kind: "denied", reason: "no_plan" } };
    const [existing] = await tx
      .select({ id: sites.id })
      .from(sites)
      .where(and(eq(sites.accountId, user.id), eq(sites.domain, target.domain)));
    if (existing) return { denied: { kind: "denied", reason: "already_added", siteId: existing.id } };
    const [{ n }] = await tx.select({ n: count() }).from(sites).where(eq(sites.accountId, user.id));
    if (entitlement.siteLimit !== null && n >= entitlement.siteLimit) {
      return { denied: { kind: "denied", reason: "site_limit", limit: entitlement.siteLimit } };
    }
    const billedExtra = entitlement.source === "subscription" && entitlement.siteLimit === null && n >= PLANS.agency.includedSites;
    if (billedExtra && !confirmExtraSite) return { denied: { kind: "denied", reason: "confirm_extra_site" } };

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
    return { siteId: site.id, runId: run.id, reserved, billedExtra };
  });

  if ("denied" in result) return result.denied;
  const { siteId, runId } = result;
  if (result.billedExtra && syncExtraSites) {
    try {
      await syncExtraSites(user.id);
    } catch (err) {
      // The site stays; the nightly sweep (or the next sync) sets the right quantity.
      console.error("extra-site sync after add failed:", err instanceof Error ? err.name : "unknown error");
    }
  }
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
