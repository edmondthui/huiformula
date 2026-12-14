import { randomInt } from "node:crypto";
import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
import type Stripe from "stripe";
import type { Db } from "@/lib/db/client";
import { billingCustomers, sites, subscriptions } from "@/lib/db/schema";
import { ACCESS_STATUSES } from "@/lib/billing/entitlement";
import { extraSitesFor, lookupKey, type Interval, type PlanId } from "@/lib/billing/plans";

export const FOUNDING_COUPON_ID = "founding-agency";

/** Absolute app origin for Stripe redirect URLs. Throws when unset so Checkout never sends buyers to the wrong host. */
export function billingBaseUrl(): string {
  const base = (process.env.BETTER_AUTH_URL ?? "").trim().replace(/\/$/, "");
  if (!base) throw new Error("Billing is not configured");
  return base;
}

/** `hui-checkout-` + 8 random lowercase letters, fresh per Checkout session. */
export function checkoutIdentifier(): string {
  let s = "";
  for (let i = 0; i < 8; i++) s += String.fromCharCode(97 + randomInt(26));
  return `hui-checkout-${s}`;
}

/**
 * The account's Stripe customer id, creating the customer once. The per-account advisory lock
 * serializes concurrent callers so an account never gets two customers; the webhook then resolves
 * subscriptions through this row.
 */
export async function getOrCreateCustomer(db: Db, stripe: Stripe, user: { id: string; email: string }): Promise<string> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`billing-customer:${user.id}`}))`);
    const [row] = await tx.select({ id: billingCustomers.stripeCustomerId }).from(billingCustomers).where(eq(billingCustomers.accountId, user.id));
    if (row) return row.id;
    const customer = await stripe.customers.create(
      { email: user.email, metadata: { accountId: user.id } },
      // A retry after a crash between create and insert gets the same customer back (24 h window).
      { idempotencyKey: `billing-customer:${user.id}` },
    );
    await tx.insert(billingCustomers).values({ accountId: user.id, stripeCustomerId: customer.id });
    return customer.id;
  });
}

/** The account's existing Stripe customer id, or null. */
export async function findCustomerId(db: Db, accountId: string): Promise<string | null> {
  const [row] = await db.select({ id: billingCustomers.stripeCustomerId }).from(billingCustomers).where(eq(billingCustomers.accountId, accountId));
  return row?.id ?? null;
}

/** Sites that count toward the plan (paused sites do not). */
export async function activeSiteCount(db: Db, accountId: string): Promise<number> {
  const [row] = await db.select({ n: count() }).from(sites).where(and(eq(sites.accountId, accountId), isNull(sites.pausedAt)));
  return row?.n ?? 0;
}

/** True when the mirror holds an access-granting subscription (active, trialing, past_due) for the account. */
export async function hasAccessSubscription(db: Db, accountId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: subscriptions.id })
    .from(subscriptions)
    .where(and(eq(subscriptions.accountId, accountId), inArray(subscriptions.status, [...ACCESS_STATUSES])))
    .limit(1);
  return Boolean(row);
}

/** Whether the founding Agency coupon can still be redeemed. A deleted/missing coupon is simply invalid. */
export async function foundingCouponValid(stripe: Stripe): Promise<boolean> {
  try {
    const coupon = await stripe.coupons.retrieve(FOUNDING_COUPON_ID);
    return coupon.valid === true;
  } catch (err) {
    if ((err as { code?: unknown })?.code === "resource_missing") return false;
    throw err;
  }
}

export type CheckoutArgs = {
  customerId: string;
  accountId: string;
  plan: PlanId;
  interval: Interval;
  activeSites: number;
  priceIds: Record<string, string>;
  foundingValid: boolean;
  baseUrl: string;
  identifier: string;
};

function priceFor(priceIds: Record<string, string>, key: string): string {
  const id = priceIds[key];
  if (!id) throw new Error(`Billing is not configured: no price for ${key}`);
  return id;
}

/**
 * Checkout Session params for a new subscription. Pure. The founding coupon is auto-applied only to
 * Agency annual while valid (Stripe rejects `discounts` together with `allow_promotion_codes`, so
 * promotion codes are offered otherwise). Never sets `payment_method_types` (dynamic payment
 * methods) or `automatic_tax` (off until a Stripe Tax registration exists).
 */
export function buildCheckoutParams(args: CheckoutArgs): Stripe.Checkout.SessionCreateParams {
  const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = [{ price: priceFor(args.priceIds, lookupKey(args.plan, args.interval)), quantity: 1 }];
  const extra = extraSitesFor(args.plan, args.activeSites);
  if (extra > 0) lineItems.push({ price: priceFor(args.priceIds, lookupKey("agency_extra_site", args.interval)), quantity: extra });

  const founding = args.plan === "agency" && args.interval === "year" && args.foundingValid;
  return {
    mode: "subscription",
    customer: args.customerId,
    client_reference_id: args.accountId,
    line_items: lineItems,
    subscription_data: { metadata: { accountId: args.accountId } },
    ...(founding ? { discounts: [{ coupon: FOUNDING_COUPON_ID }] } : { allow_promotion_codes: true }),
    success_url: `${args.baseUrl}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${args.baseUrl}/pricing`,
    integration_identifier: args.identifier,
  };
}

/**
 * Creates the Checkout session after expiring every open session of the same customer, so at most
 * one open session per customer can ever be paid (a double-clicked "Subscribe" cannot yield two
 * subscriptions). A per-account advisory lock serializes concurrent callers across list+expire+create.
 * An expire that fails because the session already left `open` (completed or expired meanwhile) is
 * ignored; any other failure is rethrown.
 */
export async function createExclusiveCheckoutSession(
  db: Db,
  stripe: Stripe,
  accountId: string,
  params: Stripe.Checkout.SessionCreateParams & { customer: string },
): Promise<Stripe.Checkout.Session> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`billing-checkout:${accountId}`}))`);
    const open = await stripe.checkout.sessions.list({ customer: params.customer, status: "open", limit: 10 });
    for (const s of open.data) {
      try {
        await stripe.checkout.sessions.expire(s.id);
      } catch (err) {
        const now = await stripe.checkout.sessions.retrieve(s.id);
        if (now.status === "open") throw err;
      }
    }
    return stripe.checkout.sessions.create(params);
  });
}
