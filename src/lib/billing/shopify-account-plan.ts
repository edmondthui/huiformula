/**
 * The account's plan through Shopify: one plan per account, the best tier among the stores linked
 * to its sites whose HUI charge in Shopify is active (the tier HUI last stored) and the account's
 * plan remainders that have not ended (time already paid for: after an uninstall, after Cancel
 * plan, and the higher tier kept while an approved downgrade waits for the end of the cycle).
 * Plans never add up; any other paying store is a duplicate subscription.
 */
import { and, eq, gt, inArray, sql, type SQL } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, shopifyPlanRemainders, sites } from "@/lib/db/schema";
import { isShopifyDowngrade, PLAN_RANK, tierOrStarter, type Interval, type PlanId, type ShopifyPlanState } from "@/lib/billing/plans";
import { LIVE_SHOPIFY_LINK_C, liveShopifyLink } from "@/lib/connectors/shopify-links";

export interface ShopifyPayingStore {
  /** `store`: a linked, installed store with an active charge; `remainder`: paid time left (see `shopify_plan_remainders`). */
  source: "store" | "remainder";
  shopDomain: string;
  shopName: string | null;
  /** The linked site; null for a remainder. */
  siteId: string | null;
  siteDomain: string | null;
  plan: PlanId;
  interval: Interval | null;
  /** False for a live store (a cancelled charge leaves a remainder instead); true for a remainder, which ends at `endsAt`. */
  cancelAtPeriodEnd: boolean;
  /** The active charge is a test charge (development stores only). */
  test: boolean;
  /** When the store was installed; for a remainder, when it was granted. */
  installedAt: Date;
  /** When a remainder ends; null for a live store. */
  endsAt: Date | null;
}

/** A downgrade waiting for the end of the cycle: the tier and interval the account moves to, and when. */
export type ShopifyPlanChange = { plan: PlanId; interval: Interval | null; on: Date };

/** Installation statuses whose plan counts: an uninstalled store gives nothing, whatever its billing status says. */
const PAYING_INSTALL_STATUSES = ["active", "error"] as const;

/** The stored tier; anything HUI doesn't know (or none) counts as Starter so a paying store is never locked out. */
export function storedShopifyTier(value: string | null): PlanId {
  return tierOrStarter(value);
}

/** Best first: highest tier, then a live store before a remainder, then the store installed (or remainder granted) first, then shop domain. */
export function byBestPlan(a: ShopifyPayingStore, b: ShopifyPayingStore): number {
  return (
    PLAN_RANK[b.plan] - PLAN_RANK[a.plan] ||
    (a.source === b.source ? 0 : a.source === "store" ? -1 : 1) ||
    a.installedAt.getTime() - b.installedAt.getTime() ||
    (a.shopDomain < b.shopDomain ? -1 : a.shopDomain > b.shopDomain ? 1 : 0)
  );
}

/**
 * The account's paying stores (live link, installed, plan active in Shopify) and its remainders
 * that end after `now`, best first.
 */
export async function shopifyPayingStores(db: Db, accountId: string, now: Date = new Date()): Promise<ShopifyPayingStore[]> {
  const [rows, remainders] = await Promise.all([
    db
      .select({
        shopDomain: shopifyInstallations.shopDomain,
        shopName: shopifyInstallations.shopName,
        siteId: sites.id,
        siteDomain: sites.domain,
        billingPlan: shopifyInstallations.billingPlan,
        interval: shopifyInstallations.billingInterval,
        test: shopifyInstallations.billingTest,
        installedAt: shopifyInstallations.installedAt,
      })
      .from(sites)
      .innerJoin(connections, eq(connections.siteId, sites.id))
      .innerJoin(shopifyInstallations, eq(shopifyInstallations.shopDomain, connections.shopDomain))
      .where(
        and(
          eq(sites.accountId, accountId),
          liveShopifyLink(),
          inArray(shopifyInstallations.status, [...PAYING_INSTALL_STATUSES]),
          eq(shopifyInstallations.billingStatus, "active"),
        ),
      ),
    db
      .select()
      .from(shopifyPlanRemainders)
      .where(and(eq(shopifyPlanRemainders.accountId, accountId), gt(shopifyPlanRemainders.endsAt, now))),
  ]);
  const live: ShopifyPayingStore[] = rows.map(({ billingPlan, ...r }) => ({
    ...r,
    source: "store",
    plan: storedShopifyTier(billingPlan),
    cancelAtPeriodEnd: false,
    endsAt: null,
  }));
  const kept: ShopifyPayingStore[] = remainders.map((r) => ({
    source: "remainder",
    shopDomain: r.shopDomain ?? "",
    shopName: r.shopName,
    siteId: null,
    siteDomain: null,
    plan: storedShopifyTier(r.plan),
    interval: r.interval,
    cancelAtPeriodEnd: true,
    test: false,
    installedAt: r.createdAt,
    endsAt: r.endsAt,
  }));
  return [...live, ...kept].sort(byBestPlan);
}

/**
 * The account's billing store: the best live store (linked, installed, charge active in Shopify,
 * as last stored); null when none. A remainder (paid time left) bills nothing, so it is never the
 * billing store. Used by `createShopifyCharge` and by the duplicate-charge check of a read.
 */
export async function accountBillingStore(db: Db, accountId: string, now: Date = new Date()): Promise<ShopifyPayingStore | null> {
  return (await shopifyPayingStores(db, accountId, now)).find((s) => s.source === "store") ?? null;
}

/**
 * The entry whose plan is the account's (best first), the rest (duplicate subscriptions and
 * remainders below it), and `changesTo` when the best entry is a remainder kept above a downgrade
 * of the same store's live charge (the tier and interval of that charge, on the remainder's end);
 * null when nothing pays.
 */
export async function getShopifyAccountPlan(
  db: Db,
  accountId: string,
  now: Date = new Date(),
): Promise<{ billing: ShopifyPayingStore; others: ShopifyPayingStore[]; changesTo: ShopifyPlanChange | null } | null> {
  const [billing, ...others] = await shopifyPayingStores(db, accountId, now);
  if (!billing) return null;
  return { billing, others, changesTo: pendingChange(billing, others) };
}

/**
 * A downgrade of one store waiting for the end of its cycle: the store's live charge and its own
 * remainder, the remainder being the account's tier (above the charge, or on the same tier from
 * annual to monthly, where the live store sorts first).
 */
function pendingChange(best: ShopifyPayingStore, others: ShopifyPayingStore[]): ShopifyPlanChange | null {
  const pair =
    best.source === "remainder"
      ? { kept: best, charge: others.find((o) => o.source === "store" && o.shopDomain === best.shopDomain) }
      : { kept: others.find((o) => o.source === "remainder" && o.shopDomain === best.shopDomain && o.plan === best.plan), charge: best };
  const { kept, charge } = pair;
  if (!kept || !charge || !kept.endsAt) return null;
  return isShopifyDowngrade(kept, charge) ? { plan: charge.plan, interval: charge.interval, on: kept.endsAt } : null;
}

/** A deferred charge carries the old cycle's end; a day's slack for how Shopify rounds it. */
const CYCLE_SLACK_MS = 86_400_000;

/**
 * One store's plan for a change of plan (`shopifyPlanMove`): its stored active charge and the
 * account's unexpired remainder for that store. `keptUntil`: when that remainder ends; `test`: the
 * active charge is a test charge (it never leaves a remainder).
 */
export async function storePlanState(db: Db, accountId: string, shopDomain: string, now: Date = new Date()): Promise<ShopifyPlanState & { keptUntil: Date | null; test: boolean }> {
  const [[row], [left]] = await Promise.all([
    db.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, shopDomain)),
    db
      .select()
      .from(shopifyPlanRemainders)
      .where(and(eq(shopifyPlanRemainders.accountId, accountId), eq(shopifyPlanRemainders.shopDomain, shopDomain), gt(shopifyPlanRemainders.endsAt, now))),
  ]);
  const active = row && row.billingStatus === "active" && row.status !== "uninstalled" ? row : null;
  const end = active?.billingPeriodEnd ?? null;
  return {
    live: active ? { plan: storedShopifyTier(active.billingPlan), interval: active.billingInterval } : null,
    kept: left ? { plan: storedShopifyTier(left.plan), interval: left.interval } : null,
    keptCoversCycle: left !== undefined && (end === null || left.endsAt.getTime() >= end.getTime() - CYCLE_SLACK_MS),
    keptUntil: left?.endsAt ?? null,
    test: active?.billingTest ?? false,
  };
}

/**
 * True (as SQL) when the account owning the row's site (`"sites"."account_id"`, so the query must
 * select from `sites`) has any site with a live Shopify link to an installed store whose HUI charge
 * in Shopify is active, or a plan remainder that has not ended. For use inside other queries.
 */
export function accountShopifyPaidSql(): SQL {
  // Qualified by hand: in a single-table select Drizzle renders columns bare, which would bind inside the subquery.
  return sql`(exists (select 1 from "sites" s2 inner join "connections" c on c.site_id = s2.id inner join "shopify_installations" i on i.shop_domain = c.shop_domain where s2.account_id = "sites"."account_id" and ${LIVE_SHOPIFY_LINK_C} and i.status in (${sql.join(
    PAYING_INSTALL_STATUSES.map((s) => sql`${s}`),
    sql`, `,
  )}) and i.billing_status = 'active') or exists (select 1 from "shopify_plan_remainders" r where r.account_id = "sites"."account_id" and r.ends_at > now()))`;
}

/** The account's billing store in a plan already read: the same rule as `accountBillingStore` (the best live store). */
export function billingStoreOf(plan: { billing: ShopifyPayingStore; others: ShopifyPayingStore[] }): ShopifyPayingStore | null {
  return [plan.billing, ...plan.others].find((s) => s.source === "store") ?? null;
}

/** The best live store charge that is not a test charge; null when none. A remainder or a test charge bills nothing real. */
export function realChargeOf(plan: { billing: ShopifyPayingStore; others: ShopifyPayingStore[] }): ShopifyPayingStore | null {
  return [plan.billing, ...plan.others].find((s) => s.source === "store" && !s.test) ?? null;
}

/**
 * The duplicate charges (spec D1): every live paying store except the best one, which is the
 * account's billing store even while a remainder of another store is the account's tier.
 */
export function duplicateStores(plan: { billing: ShopifyPayingStore; others: ShopifyPayingStore[] }): ShopifyPayingStore[] {
  return [plan.billing, ...plan.others].filter((s) => s.source === "store").slice(1);
}

/**
 * Whether a remainder's store is gone: HUI was removed from it (uninstalled, or its installation
 * deleted by `shop/redact`), or `shop/redact` blanked the remainder's store. False while HUI is
 * still installed in it (Cancel plan without an uninstall, or a waiting downgrade).
 */
export async function remainderStoreRemoved(db: Db, shopDomain: string | null): Promise<boolean> {
  if (!shopDomain) return true;
  const [row] = await db
    .select({ status: shopifyInstallations.status })
    .from(shopifyInstallations)
    .where(and(eq(shopifyInstallations.shopDomain, shopDomain), inArray(shopifyInstallations.status, [...PAYING_INSTALL_STATUSES])));
  return !row;
}
