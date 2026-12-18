import { and, desc, eq, inArray, notInArray } from "drizzle-orm";
import { isBetaUser } from "@/lib/beta";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, sites, subscriptions, user } from "@/lib/db/schema";
import { ACCESS_STATUSES, BETA_MAX_SITES, PLAN_RANK, PLANS, shopifySiteLimit, siteLimit, type PlanId } from "@/lib/billing/plans";
import { getShopifyAccountPlan, remainderStoreRemoved, shopifyPlanCoversSite } from "@/lib/billing/shopify-account-plan";
import { notConnectedItemMessage, SHOPIFY_MOVE_PLAN_MESSAGE, SHOPIFY_PLAN_NEEDED_MESSAGE } from "@/lib/connectors/platform-copy";
import { isUuid } from "@/lib/connectors/shopify-links";

export { ACCESS_STATUSES };

export type Entitlement = {
  /** `shopify`: the account's plan is billed by Shopify (a linked store pays for it; see getAccountEntitlement). */
  source: "subscription" | "beta" | "shopify" | "none";
  plan: PlanId | null;
  status: string | null;
  /** Max sites; null = unlimited (Agency pays per extra site). */
  siteLimit: number | null;
  articlesPerSite: number;
  canManageBilling: boolean;
  /**
   * The store whose Shopify plan is the account's; set only when `source === "shopify"`. For a plan
   * remainder (paid time left after a cancel or an uninstall, or a higher tier kept until a
   * downgrade's cycle ends): `endsAt`, when it ends, and `removed`, whether HUI was removed from
   * that store (its domain is "" once `shop/redact` blanked it). A live charge: `endsAt` null.
   */
  billedBy: { shopDomain: string; shopName: string | null; endsAt: Date | null; removed: boolean } | null;
  /**
   * Set only when the account's whole plan is a test charge on a development store (ruling R22): the
   * store's own site, the only one the plan covers. The account's other sites have no plan
   * (`getSiteEntitlement`), and `siteLimit` is 1.
   */
  onlySiteId?: string;
};

const NONE: Entitlement = { source: "none", plan: null, status: null, siteLimit: 0, articlesPerSite: 0, canManageBilling: false, billedBy: null };

export type SubscriptionRow = typeof subscriptions.$inferSelect;

/** The account's most recently updated subscription in an access-granting status, from the webhook mirror; null if none. */
export async function currentAccessSubscription(db: Db, accountId: string): Promise<SubscriptionRow | null> {
  const [row] = await db
    .select()
    .from(subscriptions)
    .where(and(eq(subscriptions.accountId, accountId), inArray(subscriptions.status, [...ACCESS_STATUSES])))
    .orderBy(desc(subscriptions.updatedAt))
    .limit(1);
  return row ?? null;
}

/** A first payment that never completed (abandoned, or still processing): the account never had a plan. */
const NEVER_STARTED_STATUSES = ["incomplete", "incomplete_expired"];

/**
 * The account's most recently updated subscription that actually started (any status except
 * `incomplete`/`incomplete_expired`), from the webhook mirror; null if it never had a plan.
 */
export async function latestSubscription(db: Db, accountId: string): Promise<SubscriptionRow | null> {
  const [row] = await db
    .select()
    .from(subscriptions)
    .where(and(eq(subscriptions.accountId, accountId), notInArray(subscriptions.status, NEVER_STARTED_STATUSES)))
    .orderBy(desc(subscriptions.updatedAt))
    .limit(1);
  return row ?? null;
}

export function hasPaidAccess(e: Entitlement): boolean {
  return e.source !== "none";
}

/**
 * What an account may use at `now`. One plan per account, from Stripe or Shopify (the best tier
 * among its paying linked stores and its unexpired plan remainders, see getShopifyAccountPlan);
 * plans never add up. Both: the higher tier; on a tie billed by Shopify with the Stripe plan's
 * site limit while the Stripe subscription lives. Neither: the verified beta list, else nothing.
 * A test charge counts only when there is nothing else, and covers one site (`onlySiteId`).
 * For what one site may use, ask `getSiteEntitlement`.
 */
export async function getAccountEntitlement(db: Db, u: { id: string; email: string; emailVerified: boolean }, now: Date = new Date()): Promise<Entitlement> {
  const [sub, shopify] = await Promise.all([currentAccessSubscription(db, u.id), getShopifyAccountPlan(db, u.id, now)]);
  if (shopify && (!sub || PLAN_RANK[shopify.billing.plan] >= PLAN_RANK[sub.plan])) {
    const { plan, shopDomain, shopName, source, endsAt, test, siteId } = shopify.billing;
    // Equal tiers: billed by Shopify, but the Stripe plan's site limit holds until Stripe ends (spec D2).
    const limit = test ? 1 : sub && sub.plan === plan ? siteLimit(sub.plan) : shopifySiteLimit(plan);
    const remainder = source === "remainder";
    const removed = remainder && (await remainderStoreRemoved(db, shopDomain || null));
    return {
      source: "shopify",
      plan,
      status: "active",
      siteLimit: limit,
      articlesPerSite: PLANS[plan].articlesPerSite,
      canManageBilling: false,
      billedBy: { shopDomain, shopName, endsAt: remainder ? endsAt : null, removed },
      ...(test && siteId ? { onlySiteId: siteId } : {}),
    };
  }
  if (sub) {
    return { source: "subscription", plan: sub.plan, status: sub.status, siteLimit: siteLimit(sub.plan), articlesPerSite: PLANS[sub.plan].articlesPerSite, canManageBilling: true, billedBy: null };
  }
  if (u.emailVerified && isBetaUser(u.email)) {
    return { source: "beta", plan: "agency", status: null, siteLimit: BETA_MAX_SITES, articlesPerSite: PLANS.agency.articlesPerSite, canManageBilling: false, billedBy: null };
  }
  return NONE;
}

/** Same, loading the user row first; an unknown account has no entitlement. */
export async function getAccountEntitlementById(db: Db, accountId: string, now: Date = new Date()): Promise<Entitlement> {
  const [row] = await db.select({ id: user.id, email: user.email, emailVerified: user.emailVerified }).from(user).where(eq(user.id, accountId));
  return row ? getAccountEntitlement(db, row, now) : NONE;
}

/** Whether the account may save, test and remove its own AI key: any paid access (Stripe, Shopify or beta). */
export async function aiKeyAllowed(db: Db, u: { id: string; email: string; emailVerified: boolean }): Promise<boolean> {
  return hasPaidAccess(await getAccountEntitlement(db, u));
}

/** The account's entitlement as one of its sites has it: nothing for a site a test charge doesn't cover. */
const forSite = (e: Entitlement, siteId: string): Entitlement => (e.onlySiteId !== undefined && e.onlySiteId !== siteId ? NONE : e);

/**
 * What one site may use: the account's entitlement (one plan per account; a store's plan covers
 * every site of the account), except that a plan that is only a development store's test charge
 * covers that store's own site and no other.
 */
export async function getSiteEntitlement(db: Db, u: { id: string; email: string; emailVerified: boolean }, siteId: string): Promise<Entitlement> {
  return forSite(await getAccountEntitlement(db, u), siteId);
}

/** Same, for worker code; an unknown account has no entitlement. */
export async function getSiteEntitlementById(db: Db, accountId: string, siteId: string): Promise<Entitlement> {
  return forSite(await getAccountEntitlementById(db, accountId), siteId);
}

/**
 * Whether the site's Shopify link is cut or its store no longer has HUI installed (an uninstall):
 * a plan remainder never covers writes to a store HUI was removed from. A site with no Shopify
 * connection row is not this (false).
 */
async function siteStoreGone(db: Db, siteId: string): Promise<boolean> {
  const [row] = await db
    .select({ platform: connections.platform, status: connections.status, install: shopifyInstallations.status })
    .from(connections)
    .leftJoin(shopifyInstallations, eq(shopifyInstallations.shopDomain, connections.shopDomain))
    .where(eq(connections.siteId, siteId));
  if (!row || row.platform !== "shopify") return false;
  return row.status === "disconnected" || (row.install !== "active" && row.install !== "error");
}

export type ShopifyWriteBlock = "no_plan" | "move_from_stripe" | "store_removed";

/**
 * Why HUI may not write to the site's Shopify store (apply an item, publish an article), or null
 * when it may: the site's owner has a plan billed through Shopify (any linked store's charge or a
 * remainder covers every store of the account that still has HUI installed, never a store HUI was
 * removed from; a test charge covers its own store only), or is a verified beta user. A Stripe subscription alone is not enough (spec D2):
 * `move_from_stripe` then, else `no_plan`. `store_removed`: the account has a Shopify plan, but the
 * site's store is disconnected or no longer has HUI. Reads the database only; nothing is asked of Shopify.
 */
export async function shopifyWriteBlock(db: Db, siteId: string): Promise<ShopifyWriteBlock | null> {
  if (!isUuid(siteId)) return "no_plan";
  const [owner] = await db
    .select({ accountId: sites.accountId, email: user.email, emailVerified: user.emailVerified })
    .from(sites)
    .leftJoin(user, eq(user.id, sites.accountId))
    .where(eq(sites.id, siteId));
  if (!owner) return "no_plan";
  const planned = await shopifyPlanCoversSite(db, owner.accountId, siteId);
  if (planned && !(await siteStoreGone(db, siteId))) return null;
  if (owner.email !== null && owner.emailVerified === true && isBetaUser(owner.email)) return null;
  if (planned) return "store_removed";
  return (await currentAccessSubscription(db, owner.accountId)) ? "move_from_stripe" : "no_plan";
}

/** Whether HUI may write to the site's Shopify store (see `shopifyWriteBlock`). */
export async function shopifyWriteAllowed(db: Db, siteId: string): Promise<boolean> {
  return (await shopifyWriteBlock(db, siteId)) === null;
}

/**
 * The failed item's copy when HUI may not write to the site's Shopify store: choose a plan
 * (`SHOPIFY_PLAN_NEEDED_MESSAGE`), move the card plan to Shopify (`SHOPIFY_MOVE_PLAN_MESSAGE`), or
 * reconnect a store HUI was removed from; null when the write is allowed.
 */
export async function shopifyWriteBlockedMessage(db: Db, siteId: string): Promise<string | null> {
  const block = await shopifyWriteBlock(db, siteId);
  if (block === null) return null;
  if (block === "store_removed") return notConnectedItemMessage("shopify");
  return block === "move_from_stripe" ? SHOPIFY_MOVE_PLAN_MESSAGE : SHOPIFY_PLAN_NEEDED_MESSAGE;
}

/**
 * What the UI needs to gate paid features: `paid` = may use them; `inactive` = not paid, but had a
 * Stripe plan that ended (show "Reactivate"). With `siteId`, that site's state (`getSiteEntitlement`);
 * without, the account's.
 */
export const getPaidState: (db: Db, u: { id: string; email: string; emailVerified: boolean }, siteId?: string) => Promise<{ paid: boolean; inactive: boolean }> = async (db, u, siteId) => {
  const paid = hasPaidAccess(siteId ? await getSiteEntitlement(db, u, siteId) : await getAccountEntitlement(db, u));
  if (paid) return { paid, inactive: false };
  return { paid, inactive: (await latestSubscription(db, u.id)) !== null };
};
