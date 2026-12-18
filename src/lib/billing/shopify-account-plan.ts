/**
 * The account's plan through Shopify: one plan per account, the best tier among the stores linked
 * to its sites whose HUI charge in Shopify is active (the tier HUI last stored) and the account's
 * plan remainders that have not ended (time already paid for: after an uninstall, after Cancel
 * plan, and the higher tier kept while an approved downgrade waits for the end of the cycle).
 * Plans never add up; any other paying store is a duplicate subscription.
 *
 * A test charge (Shopify bills it to nobody; development stores only) covers its own store's site
 * and nothing else (ruling R22). Beside anything that really pays, or the beta list, it adds nothing
 * to the account's plan. With nothing else it is the account's plan, for that one site: whoever
 * reads `getShopifyAccountPlan` finds `billing.test` true then, and only then.
 */
import { and, eq, gt, inArray, sql, type SQL } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { isBetaUser } from "@/lib/beta";
import { connections, shopifyInstallations, shopifyPlanRemainders, sites, subscriptions, user } from "@/lib/db/schema";
import { ACCESS_STATUSES, billsLater, isShopifyDowngrade, PLAN_RANK, tierOrStarter, type Interval, type PlanId, type ShopifyPlanState } from "@/lib/billing/plans";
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
  /** A live store whose charge Shopify hasn't billed yet: when it first does. Until then it gives no tier. */
  startsAt?: Date;
}

/** A change waiting for the end of the paid cycle: the tier and interval the account moves to, and when. */
export type ShopifyPlanChange = { plan: PlanId; interval: Interval | null; on: Date };

/** Installation statuses whose plan counts: an uninstalled store gives nothing, whatever its billing status says. */
const PAYING_INSTALL_STATUSES = ["active", "error"] as const;

/** The stored tier; anything HUI doesn't know (or none) counts as Starter so a paying store is never locked out. */
export function storedShopifyTier(value: string | null): PlanId {
  return tierOrStarter(value);
}

/** Best first: what is paid for now before a charge not billed yet, then highest tier, then a live store before a remainder, then the store installed (or remainder granted) first, then shop domain. */
export function byBestPlan(a: ShopifyPayingStore, b: ShopifyPayingStore): number {
  return (
    Number(a.startsAt !== undefined) - Number(b.startsAt !== undefined) ||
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
        billingBillsFrom: shopifyInstallations.billingBillsFrom,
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
  const live: ShopifyPayingStore[] = rows.map(({ billingPlan, billingBillsFrom, ...r }) => ({
    ...r,
    ...(billingBillsFrom && billsLater({ billingBillsFrom }, now) ? { startsAt: billingBillsFrom } : {}),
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
 * The account's billing store among its real charges (`test: false`) or among its test charges
 * (`test: true`): the best live store (linked, installed, charge active in Shopify, as last stored);
 * null when none. The two kinds never count against each other (ruling R22): one real charge per
 * account, and one test charge per account. A remainder (paid time left) bills nothing, so it is
 * never the billing store. Used by `createShopifyCharge` and by the duplicate-charge check of a read.
 */
export async function accountBillingStore(db: Db, accountId: string, kind: { test: boolean }, now: Date = new Date()): Promise<ShopifyPayingStore | null> {
  return (await shopifyPayingStores(db, accountId, now)).find((s) => s.source === "store" && s.test === kind.test) ?? null;
}

/** The account's live stores on a test charge, best first, whatever else pays for the account. */
export async function shopifyTestStores(db: Db, accountId: string, now: Date = new Date()): Promise<ShopifyPayingStore[]> {
  return (await shopifyPayingStores(db, accountId, now)).filter((s) => s.test);
}

/**
 * Whether a plan through Shopify covers writes to the store of this site: a real charge or a
 * remainder covers every site of the account, a test charge only its own store's site, and a charge
 * Shopify hasn't billed yet none.
 */
export async function shopifyPlanCoversSite(db: Db, accountId: string, siteId: string): Promise<boolean> {
  return (await shopifyPayingStores(db, accountId)).some((s) => s.startsAt === undefined && (!s.test || s.siteId === siteId));
}

/** Whether the account has a plan without Shopify: a card plan, or the verified beta list. */
async function plannedWithoutShopify(db: Db, accountId: string): Promise<boolean> {
  const [[sub], [owner]] = await Promise.all([
    db
      .select({ id: subscriptions.id })
      .from(subscriptions)
      .where(and(eq(subscriptions.accountId, accountId), inArray(subscriptions.status, [...ACCESS_STATUSES])))
      .limit(1),
    db.select({ email: user.email, emailVerified: user.emailVerified }).from(user).where(eq(user.id, accountId)),
  ]);
  return sub !== undefined || (owner !== undefined && owner.emailVerified && isBetaUser(owner.email));
}

/**
 * The entry whose plan is the account's (best first), the rest (duplicate subscriptions and
 * remainders below it), and `changesTo` when the best entry is a remainder kept above a downgrade
 * of the same store's live charge (the tier and interval of that charge, on the remainder's end);
 * null when nothing pays. Test charges are left out beside anything that really pays; a test charge
 * is the plan (`billing.test`) only of an account with nothing else, a card plan and the beta list
 * included, and then covers `billing.siteId` only. A charge Shopify hasn't billed yet is never the
 * plan: it is among `others`, and what `changesTo` says (see `shopifyStartingLater` when it is all there is).
 */
export async function getShopifyAccountPlan(
  db: Db,
  accountId: string,
  now: Date = new Date(),
): Promise<{ billing: ShopifyPayingStore; others: ShopifyPayingStore[]; changesTo: ShopifyPlanChange | null } | null> {
  const paying = await shopifyPayingStores(db, accountId, now);
  const real = paying.filter((s) => !s.test);
  const [billing, ...others] = real.some((s) => !s.startsAt) ? real : paying;
  if (!billing || billing.startsAt || (billing.test && (await plannedWithoutShopify(db, accountId)))) return null;
  return { billing, others, changesTo: pendingChange(billing, others) };
}

/**
 * The store whose approved charge Shopify bills later, for an account with nothing paid for through
 * Shopify until then (two pages for lower plans approved one after the other); null otherwise.
 */
export async function shopifyStartingLater(db: Db, accountId: string, now: Date = new Date()): Promise<(ShopifyPayingStore & { startsAt: Date }) | null> {
  const real = (await shopifyPayingStores(db, accountId, now)).filter((s) => !s.test);
  const [first] = real;
  return first?.startsAt ? { ...first, startsAt: first.startsAt } : null;
}

/**
 * A change of one store waiting for the end of its cycle: the store's live charge and its own
 * remainder, the remainder being the account's tier (above the charge, or on the same tier from
 * annual to monthly, where the live store sorts first). A charge Shopify hasn't billed yet says itself
 * when it starts, whatever its tier.
 */
function pendingChange(best: ShopifyPayingStore, others: ShopifyPayingStore[]): ShopifyPlanChange | null {
  const pair =
    best.source === "remainder"
      ? { kept: best, charge: others.find((o) => o.source === "store" && o.shopDomain === best.shopDomain) }
      : { kept: others.find((o) => o.source === "remainder" && o.shopDomain === best.shopDomain && o.plan === best.plan), charge: best };
  const { kept, charge } = pair;
  if (charge?.startsAt) return { plan: charge.plan, interval: charge.interval, on: charge.startsAt };
  if (!kept || !charge || !kept.endsAt) return null;
  return isShopifyDowngrade(kept, charge) ? { plan: charge.plan, interval: charge.interval, on: kept.endsAt } : null;
}

/**
 * One store's plan for a change of plan (`shopifyPlanMove`): its stored active charge and the
 * account's unexpired remainder for that store. `keptUntil`: when the live charge is first billed, if
 * that is ahead, else when that remainder ends; `test`: the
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
  const unbilled = active !== null && billsLater(active, now);
  return {
    live: active ? { plan: storedShopifyTier(active.billingPlan), interval: active.billingInterval } : null,
    kept: left ? { plan: storedShopifyTier(left.plan), interval: left.interval } : null,
    ...(unbilled ? { unbilled } : {}),
    keptUntil: unbilled ? active!.billingBillsFrom : (left?.endsAt ?? null),
    test: active?.billingTest ?? false,
  };
}

/**
 * True (as SQL) when the account owning the row's site (`"sites"."account_id"`, so the query must
 * select from `sites`) has any site with a live Shopify link to an installed store whose HUI charge
 * in Shopify is active, or a plan remainder that has not ended. A test charge counts for its own
 * store's site row only. For use inside other queries.
 */
export function accountShopifyPaidSql(): SQL {
  // Qualified by hand: in a single-table select Drizzle renders columns bare, which would bind inside the subquery.
  return sql`(exists (select 1 from "sites" s2 inner join "connections" c on c.site_id = s2.id inner join "shopify_installations" i on i.shop_domain = c.shop_domain where s2.account_id = "sites"."account_id" and ${LIVE_SHOPIFY_LINK_C} and i.status in (${sql.join(
    PAYING_INSTALL_STATUSES.map((s) => sql`${s}`),
    sql`, `,
  )}) and i.billing_status = 'active' and (i.billing_bills_from is null or i.billing_bills_from <= now()) and (not i.billing_test or s2.id = "sites"."id")) or exists (select 1 from "shopify_plan_remainders" r where r.account_id = "sites"."account_id" and r.ends_at > now()))`;
}

/** The store whose charge is behind a plan already read: its best live store. */
export function billingStoreOf(plan: { billing: ShopifyPayingStore; others: ShopifyPayingStore[] }): ShopifyPayingStore | null {
  return [plan.billing, ...plan.others].find((s) => s.source === "store") ?? null;
}

/** The best live store charge that is not a test charge and that Shopify bills now; null when none. A remainder or a test charge bills nothing real. */
export function realChargeOf(plan: { billing: ShopifyPayingStore; others: ShopifyPayingStore[] }): ShopifyPayingStore | null {
  return [plan.billing, ...plan.others].find((s) => s.source === "store" && !s.test && !s.startsAt) ?? null;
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
