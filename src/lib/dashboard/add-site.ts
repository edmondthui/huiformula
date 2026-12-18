import { and, count, eq, sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { runs, shopifyInstallations, sites } from "@/lib/db/schema";
import { currentAccessSubscription, getAccountEntitlement } from "@/lib/billing/entitlement";
import type { PlanDestination } from "@/lib/billing/plan-links";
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
  /** Added from a Shopify store pass: the site only, no audit on HUI's key. */
  | { kind: "added"; siteId: string }
  | { kind: "queued"; siteId: string; runId: string }
  | { kind: "denied"; reason: "no_plan" | "email_unverified" | "invalid_url" | "already_added" | "confirm_extra_site"; siteId?: string }
  /**
   * `limit` is the plan's site count, for "Your plan includes N sites."; `billedBy` says who bills
   * the plan (`shopify`: the account's plan is billed through Shopify; else `stripe`, beta included),
   * so the form can name the Shopify Agency cap. `testCharge`: the plan is only a development
   * store's test charge, which covers that store and no other site.
   */
  | { kind: "denied"; reason: "site_limit"; limit: number; billedBy: "shopify" | "stripe"; testCharge?: true };

export type AddSiteReason = Extract<AddSiteDecision, { kind: "denied" }>["reason"];

/**
 * A refused add, as the add-site form shows it. `url` is echoed back for confirm_extra_site;
 * `destination` is where the account's plan link leads, for no_plan and site_limit.
 */
export type AddSiteNotice =
  | { reason: "no_plan"; destination: PlanDestination }
  | { reason: Exclude<AddSiteReason, "no_plan">; siteId?: string; limit?: number; billedBy?: "shopify" | "stripe"; testCharge?: true; url?: string; destination?: PlanDestination };

/**
 * "Add a site": creates the site and its first audit run (mode 'beta', HUI's own key, until BYOK
 * audits arrive) in one transaction, reserving the run's budget against the platform daily cap.
 * Over the cap the run is left queued for the hourly release. Enqueue happens after commit; if it
 * fails the reservation is given back and the run waits for the hourly release. No free-audit claim row.
 *
 * Access comes from the account's entitlement (Stripe, Shopify or beta: one plan per account). The
 * plan's limit counts every site of the account, paused or not, a Shopify-linked one included,
 * under the per-account lock enforceSiteLimit also takes:
 * enforceSiteLimit keeps the oldest N sites active (paused ones included), and a new site is the
 * newest, so it stays active only if the account has fewer than N sites. A site accepted here is
 * never paused by the next enforceSiteLimit run on the same plan. Agency billed through Shopify
 * stops at 10 (`site_limit`, `billedBy: "shopify"`). A plan that is only a test charge has a limit of 1,
 * its own store's site (`testCharge`). Stripe Agency has no cap but each site past
 * the 10 included is billed: the owner must confirm (`confirmExtraSite`), and after commit
 * `syncExtraSites` updates the Stripe quantity. That holds whenever a live Stripe Agency
 * subscription sets the (unlimited) limit, including the tie with a Shopify Agency charge (source
 * `shopify`, Stripe's limit, spec D2): the extra site is charged in Stripe, so it is confirmed. A
 * failed sync is logged and the site stays; the nightly sweep repairs the quantity.
 *
 * `viaShopify`: the store's own domain, added from the Shopify link page. The caller has checked
 * the store pass; here the store must be installed and the address must be its primary domain or
 * its myshopify address (else `invalid_url`). The account needs no plan for it and the site is
 * added even over the limit (an install must not dead-end): `no_plan` and `site_limit` don't apply.
 * The duplicate check under the lock does, and so does the Stripe Agency extra-site charge: past
 * the included sites the owner confirms it first, as above (ruling R19). The caller links it and runs `enforceSiteLimit`, which pauses it when the account is over its limit. It
 * never starts an audit on HUI's key (`{ kind: "added" }`, no run, no spend reserved): its first
 * audit comes when the link is added and the account has a plan (`afterShopifyLinkChange`), or
 * once the store's plan is active (`refreshShopifyBilling`).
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
  /** The store this site is added for, from a verified store pass (see above). */
  viaShopify?: { shop: string };
}): Promise<AddSiteDecision> {
  const { db, user, rawUrl, now, dailyTokenCap, enqueue, confirmExtraSite = false, syncExtraSites, viaShopify } = args;
  if (!user.emailVerified) return { kind: "denied", reason: "email_unverified" };
  if (!viaShopify && (await getAccountEntitlement(db, user)).source === "none") return { kind: "denied", reason: "no_plan" };

  let target: ReturnType<typeof normalizeInputUrl>;
  try {
    target = normalizeInputUrl(rawUrl);
  } catch (err) {
    if (err instanceof InvalidUrlError) return { kind: "denied", reason: "invalid_url" };
    throw err;
  }
  if (viaShopify && !(await isStoreDomain(db, viaShopify.shop, target.domain))) return { kind: "denied", reason: "invalid_url" };

  const day = utcDay(now);
  type TxResult =
    | { denied: Extract<AddSiteDecision, { kind: "denied" }> }
    | { siteId: string; runId: string | null; reserved: boolean; billedExtra: boolean };
  const result = await db.transaction(async (tx): Promise<TxResult> => {
    // Serialise one account's adds (and enforceSiteLimit) so the limit and duplicate checks cannot be raced past.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${siteLockKey(user.id)}))`);
    // Re-read under the lock: a webhook may have changed the plan since the check above.
    const entitlement = await getAccountEntitlement(tx as unknown as Db, user);
    if (!viaShopify && entitlement.source === "none") return { denied: { kind: "denied", reason: "no_plan" } };
    const [existing] = await tx
      .select({ id: sites.id })
      .from(sites)
      .where(and(eq(sites.accountId, user.id), eq(sites.domain, target.domain)));
    if (existing) return { denied: { kind: "denied", reason: "already_added", siteId: existing.id } };
    // Every site counts, paused or Shopify-linked.
    const [{ n }] = await tx.select({ n: count() }).from(sites).where(eq(sites.accountId, user.id));
    if (!viaShopify && entitlement.siteLimit !== null && n >= entitlement.siteLimit) {
      const billedBy = entitlement.source === "shopify" ? "shopify" : "stripe";
      return { denied: { kind: "denied", reason: "site_limit", limit: entitlement.siteLimit, billedBy, ...(entitlement.onlySiteId ? { testCharge: true as const } : {}) } };
    }
    // Extra sites are billed in Stripe: whenever a live Stripe Agency plan sets the (unlimited) limit,
    // including the tie with a Shopify Agency charge (source "shopify", Stripe's limit).
    const stripe = entitlement.siteLimit === null ? await currentAccessSubscription(tx as unknown as Db, user.id) : null;
    const billedExtra = stripe?.plan === "agency" && n >= PLANS.agency.includedSites;
    if (billedExtra && !confirmExtraSite) return { denied: { kind: "denied", reason: "confirm_extra_site" } };

    const [site] = await tx
      .insert(sites)
      .values({ accountId: user.id, url: target.startUrl, domain: target.domain, createdAt: now })
      .returning({ id: sites.id });
    // Never an audit on HUI's own key for a site added from a store pass.
    if (viaShopify) return { siteId: site.id, runId: null, reserved: false, billedExtra };
    const { runId, reserved } = await queueFirstAudit(tx as unknown as Db, site.id, day, dailyTokenCap);
    return { siteId: site.id, runId, reserved, billedExtra };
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
  if (runId === null) return { kind: "added", siteId };
  const handed = await handOffFirstAudit(db, { runId, reserved: result.reserved }, day, enqueue);
  return { kind: handed, siteId, runId };
}

/**
 * A site's first audit (mode 'beta', HUI's own key), inside the caller's transaction: the queued
 * run, with its budget reserved against today's platform cap when it fits (else it waits for the
 * hourly release). Hand it off with `handOffFirstAudit` after commit.
 */
export async function queueFirstAudit(tx: Db, siteId: string, day: string, dailyTokenCap: number): Promise<{ runId: string; reserved: boolean }> {
  const [run] = await tx
    .insert(runs)
    .values({ siteId, type: "audit", mode: "beta", status: "queued", tokenBudget: BETA_TOKEN_BUDGET })
    .returning({ id: runs.id });
  const reserved = await reserveSpend(tx, day, BETA_TOKEN_BUDGET, dailyTokenCap);
  if (reserved) await tx.update(runs).set({ spendReserved: true, spendDay: day }).where(eq(runs.id, run.id));
  return { runId: run.id, reserved };
}

/**
 * After commit: enqueues a first audit whose budget was reserved (`"started"`). Unreserved, or the
 * enqueue failed (the reservation is given back), it stays queued for the hourly release (`"queued"`).
 */
export async function handOffFirstAudit(
  db: Db,
  queued: { runId: string; reserved: boolean },
  day: string,
  enqueue: (runId: string) => Promise<void>,
): Promise<"started" | "queued"> {
  if (!queued.reserved) return "queued";
  try {
    await enqueue(queued.runId);
  } catch {
    await db.transaction(async (tx) => {
      await tx.update(runs).set({ spendReserved: false, spendDay: null }).where(eq(runs.id, queued.runId));
      await releaseSpend(tx as unknown as Db, day, BETA_TOKEN_BUDGET);
    });
    return "queued";
  }
  return "started";
}

/** Same rule as `normalizeWpUrl`: lowercase, no trailing dot, no leading `www.`. */
const bareHost = (host: string) => host.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");

/** True when `domain` is the installed store's primary domain or its myshopify address. */
async function isStoreDomain(db: Db, shop: string, domain: string): Promise<boolean> {
  const [install] = await db
    .select({ status: shopifyInstallations.status, shopDomain: shopifyInstallations.shopDomain, primaryHost: shopifyInstallations.shopPrimaryHost })
    .from(shopifyInstallations)
    .where(eq(shopifyInstallations.shopDomain, shop));
  if (!install || install.status !== "active") return false;
  const hosts = [install.shopDomain, install.primaryHost].filter((h): h is string => !!h).map(bareHost);
  return hosts.includes(bareHost(domain));
}
