import { and, desc, eq, inArray, ne, notInArray, sql, type SQL } from "drizzle-orm";
import { isBetaUser } from "@/lib/beta";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, sites, subscriptions, user } from "@/lib/db/schema";
import { BETA_MAX_SITES, PLANS, siteLimit, type PlanId } from "@/lib/billing/plans";

/** Subscription statuses that grant paid access (`past_due` = Stripe is still retrying the card). */
export const ACCESS_STATUSES = ["active", "trialing", "past_due"] as const;

export type Entitlement = {
  /** `shopify`: this one site is paid for by its store's Shopify plan (see getSiteEntitlement). */
  source: "subscription" | "beta" | "shopify" | "none";
  plan: PlanId | null;
  status: string | null;
  /** Max sites; null = unlimited (Agency pays per extra site). */
  siteLimit: number | null;
  articlesPerSite: number;
  canManageBilling: boolean;
};

const NONE: Entitlement = { source: "none", plan: null, status: null, siteLimit: 0, articlesPerSite: 0, canManageBilling: false };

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

/** What an account may use: a live subscription wins, then the verified beta list, else nothing. */
export async function getAccountEntitlement(db: Db, u: { id: string; email: string; emailVerified: boolean }): Promise<Entitlement> {
  const sub = await currentAccessSubscription(db, u.id);
  if (sub) {
    return { source: "subscription", plan: sub.plan, status: sub.status, siteLimit: siteLimit(sub.plan), articlesPerSite: PLANS[sub.plan].articlesPerSite, canManageBilling: true };
  }
  if (u.emailVerified && isBetaUser(u.email)) {
    return { source: "beta", plan: "agency", status: null, siteLimit: BETA_MAX_SITES, articlesPerSite: PLANS.agency.articlesPerSite, canManageBilling: false };
  }
  return NONE;
}

/** Same, loading the user row first; an unknown account has no entitlement. */
export async function getAccountEntitlementById(db: Db, accountId: string): Promise<Entitlement> {
  const [row] = await db.select({ id: user.id, email: user.email, emailVerified: user.emailVerified }).from(user).where(eq(user.id, accountId));
  return row ? getAccountEntitlement(db, row) : NONE;
}

/**
 * True (as SQL) when the row's site (`"sites"."id"`, so the query must select from `sites`) is
 * linked to a store whose HUI plan in Shopify is active: a live Shopify connection (not
 * disconnected) whose installation's `billingStatus` is `active` (what the Partner API last said).
 * For use inside other queries.
 */
export function shopifyPlanActiveSql(): SQL {
  // Qualified by hand: Drizzle renders `sites.id` as a bare "id" in a single-table select, which
  // inside this subquery would bind to the connection's own id.
  return sql`exists (select 1 from "connections" c inner join "shopify_installations" i on i.shop_domain = c.shop_domain where c.site_id = "sites"."id" and c.platform = 'shopify' and c.status <> 'disconnected' and i.billing_status = 'active')`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether the site's store has an active HUI plan in Shopify. */
export async function shopifyPlanActive(db: Db, siteId: string): Promise<boolean> {
  if (!UUID.test(siteId)) return false;
  const [row] = await db
    .select({ id: connections.id })
    .from(connections)
    .innerJoin(shopifyInstallations, eq(shopifyInstallations.shopDomain, connections.shopDomain))
    .where(
      and(
        eq(connections.siteId, siteId),
        eq(connections.platform, "shopify"),
        ne(connections.status, "disconnected"),
        eq(shopifyInstallations.billingStatus, "active"),
      ),
    );
  return row !== undefined;
}

/**
 * Whether any site of the account is linked to a store whose HUI plan in Shopify is active. Only
 * for account-level settings a store's plan needs to work (the AI key HUI runs that site's work
 * on: the owner's own, else HUI's free key, see `getActiveKey`); it never raises the account's
 * own entitlement.
 */
export async function hasAnyShopifyPaidSite(db: Db, accountId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: sites.id })
    .from(sites)
    .innerJoin(connections, eq(connections.siteId, sites.id))
    .innerJoin(shopifyInstallations, eq(shopifyInstallations.shopDomain, connections.shopDomain))
    .where(
      and(
        eq(sites.accountId, accountId),
        eq(connections.platform, "shopify"),
        ne(connections.status, "disconnected"),
        eq(shopifyInstallations.billingStatus, "active"),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Whether the account may save, test and remove its own AI key: a paid account (Stripe or beta),
 * or one that owns a site whose store pays through Shopify (that site's audits, proposals and
 * articles run on this key, or on HUI's free key while there is none).
 */
export async function aiKeyAllowed(db: Db, u: { id: string; email: string; emailVerified: boolean }): Promise<boolean> {
  return hasPaidAccess(await getAccountEntitlement(db, u)) || (await hasAnyShopifyPaidSite(db, u.id));
}

/**
 * What one site may use. A store's active Shopify plan pays for its own linked site (Starter's
 * limits, no Stripe billing to manage); every other site, and a store without a plan, falls back
 * to the account's entitlement. A store's plan never raises the account or another site.
 */
export async function getSiteEntitlement(db: Db, u: { id: string; email: string; emailVerified: boolean }, siteId: string): Promise<Entitlement> {
  if (await shopifyPlanActive(db, siteId)) {
    return { source: "shopify", plan: "starter", status: "active", siteLimit: null, articlesPerSite: PLANS.starter.articlesPerSite, canManageBilling: false };
  }
  return getAccountEntitlement(db, u);
}

/** Same, for worker code: loads the owner first; an unknown account has no entitlement. */
export async function getSiteEntitlementById(db: Db, accountId: string, siteId: string): Promise<Entitlement> {
  const [row] = await db.select({ id: user.id, email: user.email, emailVerified: user.emailVerified }).from(user).where(eq(user.id, accountId));
  return row ? getSiteEntitlement(db, row, siteId) : NONE;
}

/**
 * Whether HUI may write to the site's Shopify store (apply an item, publish an article): the
 * store's HUI plan in Shopify is active, or the owner is a verified beta user. A Stripe
 * subscription alone is not enough: a store is billed through Shopify.
 */
export async function shopifyWriteAllowed(db: Db, siteId: string): Promise<boolean> {
  if (await shopifyPlanActive(db, siteId)) return true;
  if (!UUID.test(siteId)) return false;
  const [owner] = await db
    .select({ email: user.email, emailVerified: user.emailVerified })
    .from(sites)
    .innerJoin(user, eq(user.id, sites.accountId))
    .where(eq(sites.id, siteId));
  return owner !== undefined && owner.emailVerified && isBetaUser(owner.email);
}

/**
 * What the UI needs to gate paid features: `paid` = may use them; `inactive` = not paid, but had a plan that ended (show "Reactivate").
 * With `siteId`, for that site (a store's Shopify plan counts, see getSiteEntitlement).
 */
export async function getPaidState(db: Db, u: { id: string; email: string; emailVerified: boolean }, siteId?: string): Promise<{ paid: boolean; inactive: boolean }> {
  const paid = hasPaidAccess(siteId === undefined ? await getAccountEntitlement(db, u) : await getSiteEntitlement(db, u, siteId));
  if (paid) return { paid, inactive: false };
  return { paid, inactive: (await latestSubscription(db, u.id)) !== null };
}
