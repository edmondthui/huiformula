import { and, desc, eq, inArray, notInArray } from "drizzle-orm";
import { isBetaUser } from "@/lib/beta";
import type { Db } from "@/lib/db/client";
import { subscriptions, user } from "@/lib/db/schema";
import { BETA_MAX_SITES, PLANS, siteLimit, type PlanId } from "@/lib/billing/plans";

/** Subscription statuses that grant paid access (`past_due` = Stripe is still retrying the card). */
export const ACCESS_STATUSES = ["active", "trialing", "past_due"] as const;

export type Entitlement = {
  source: "subscription" | "beta" | "none";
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

/** What the UI needs to gate paid features: `paid` = may use them; `inactive` = not paid, but had a plan that ended (show "Reactivate"). */
export async function getPaidState(db: Db, u: { id: string; email: string; emailVerified: boolean }): Promise<{ paid: boolean; inactive: boolean }> {
  const paid = hasPaidAccess(await getAccountEntitlement(db, u));
  if (paid) return { paid, inactive: false };
  return { paid, inactive: (await latestSubscription(db, u.id)) !== null };
}
