import { randomInt, randomUUID } from "node:crypto";
import { and, count, eq, isNull, not, sql } from "drizzle-orm";
import type Stripe from "stripe";
import type { Db } from "@/lib/db/client";
import { billingCustomers, sites } from "@/lib/db/schema";
import { ACCESS_STATUSES, currentAccessSubscription } from "@/lib/billing/entitlement";
import { extraSitesFor, lookupKey, type Interval, type PlanId } from "@/lib/billing/plans";
import { shopifyLinkedSite } from "@/lib/billing/site-limit";

export const FOUNDING_COUPON_ID = "founding-agency";

/**
 * Per-request options for every Stripe call made while a Postgres advisory lock or transaction is
 * held. The global client allows 15 s and 2 retries (up to ~45 s); under a lock that would block
 * every other writer of the same key for that long. One 5 s attempt bounds it: a slow Stripe call
 * fails fast, the transaction rolls back, and the caller's own retry path (Stripe's webhook retry,
 * the user's next click) runs it again.
 */
export const IN_LOCK_STRIPE_OPTIONS = { timeout: 5_000, maxNetworkRetries: 0 } as const satisfies Stripe.RequestOptions;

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
 * serializes concurrent callers (a double submit finds the first caller's row), so an account never
 * gets two customers; the webhook then resolves subscriptions through this row.
 *
 * Crash recovery (customer created in Stripe, row never inserted) does not rely on a fixed
 * idempotency key: a fixed per-account key would, within Stripe's 24 h window, replay a customer
 * that has since been deleted. Instead a live customer tagged with this account (listed by email;
 * Stripe's list never returns deleted customers) is reused, and a new one is created with a key
 * unique to this attempt.
 */
export async function getOrCreateCustomer(db: Db, stripe: Stripe, user: { id: string; email: string }): Promise<string> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`billing-customer:${user.id}`}))`);
    const [row] = await tx.select({ id: billingCustomers.stripeCustomerId }).from(billingCustomers).where(eq(billingCustomers.accountId, user.id));
    if (row) return row.id;
    const existing = await stripe.customers.list({ email: user.email, limit: 100 }, IN_LOCK_STRIPE_OPTIONS);
    const orphan = existing.data.find((c) => c.metadata?.accountId === user.id);
    const customerId =
      orphan?.id ??
      (await stripe.customers.create({ email: user.email, metadata: { accountId: user.id } }, { idempotencyKey: `billing-customer:${user.id}:${randomUUID()}`, ...IN_LOCK_STRIPE_OPTIONS })).id;
    await tx.insert(billingCustomers).values({ accountId: user.id, stripeCustomerId: customerId });
    return customerId;
  });
}

/** The account's existing Stripe customer id, or null. */
export async function findCustomerId(db: Db, accountId: string): Promise<string | null> {
  const [row] = await db.select({ id: billingCustomers.stripeCustomerId }).from(billingCustomers).where(eq(billingCustomers.accountId, accountId));
  return row?.id ?? null;
}

/** Sites that count toward the plan (paused sites and sites linked to a Shopify store, billed by Shopify, do not). */
export async function activeSiteCount(db: Db, accountId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(sites)
    .where(and(eq(sites.accountId, accountId), isNull(sites.pausedAt), not(shopifyLinkedSite)));
  return row?.n ?? 0;
}

/** True when the mirror holds an access-granting subscription (active, trialing, past_due) for the account. */
export async function hasAccessSubscription(db: Db, accountId: string): Promise<boolean> {
  return (await currentAccessSubscription(db, accountId)) !== null;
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

/** Stripe refused a Checkout session because of its coupon (e.g. the founding coupon hit its redemption limit after `foundingCouponValid`). */
export function isCouponRejected(err: unknown): boolean {
  const e = err as { type?: unknown; code?: unknown; param?: unknown } | null;
  if (e?.type !== "StripeInvalidRequestError") return false;
  return e.code === "coupon_expired" || (typeof e.param === "string" && e.param.startsWith("discounts"));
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

/** The Price id for a lookup key; throws when the catalog lacks it. */
export function priceFor(priceIds: Record<string, string>, key: string): string {
  const id = priceIds[key];
  if (!id) throw new Error(`Billing is not configured: no price for ${key}`);
  return id;
}

/** Shown above Stripe Checkout's pay button: the plan renews until cancelled. */
export function renewalNotice(interval: Interval): string {
  return `Your plan renews automatically every ${interval} until you cancel. Cancel anytime in Billing.`;
}

/**
 * Checkout Session params for a new subscription. Pure. The founding coupon is auto-applied only to
 * Agency annual while valid (Stripe rejects `discounts` together with `allow_promotion_codes`, so
 * promotion codes are offered otherwise). Never sets `payment_method_types` (dynamic payment
 * methods) or `automatic_tax` (off until a Stripe Tax registration exists).
 */
export function buildCheckoutParams(args: CheckoutArgs): CustomerSessionParams {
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
    // Needs a Terms of Service URL in the Stripe dashboard (Settings > Public details), or Stripe rejects the session.
    consent_collection: { terms_of_service: "required" },
    custom_text: { submit: { message: renewalNotice(args.interval) } },
    success_url: `${args.baseUrl}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${args.baseUrl}/pricing`,
    integration_identifier: args.identifier,
  };
}

/** Checkout Session params that always name the customer (what `createExclusiveCheckoutSession` needs). */
export type CustomerSessionParams = Stripe.Checkout.SessionCreateParams & { customer: string };

export type ExclusiveCheckoutResult =
  | { kind: "created"; session: Stripe.Checkout.Session }
  /** The customer already paid (a session completed) or Stripe already has a live subscription: no new session. */
  | { kind: "already_subscribed" };

const ACCESS = new Set<string>(ACCESS_STATUSES);

/**
 * Creates a Checkout session only when the customer can't end up with two subscriptions. Under a
 * per-account advisory lock (so concurrent submits serialize):
 * 1. Expire every open session of the customer. If an expire fails, the session is re-read: if it
 *    is `complete` (paid in another tab) we abort; if it is still `open` the error is rethrown; if it
 *    has already expired we go on.
 * 2. Ask Stripe directly (the local mirror lags the webhook) for the customer's subscriptions; any in
 *    an access status means abort. This runs after step 1, so no session can complete in between
 *    and a checkout paid before the list call is still caught here.
 * 3. Create the session.
 */
export async function createExclusiveCheckoutSession(
  db: Db,
  stripe: Stripe,
  accountId: string,
  params: CustomerSessionParams,
): Promise<ExclusiveCheckoutResult> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`billing-checkout:${accountId}`}))`);
    // A customer has at most a handful of open sessions: each new one expires the earlier ones.
    const open = await stripe.checkout.sessions.list({ customer: params.customer, status: "open", limit: 10 }, IN_LOCK_STRIPE_OPTIONS);
    for (const s of open.data) {
      try {
        await stripe.checkout.sessions.expire(s.id, {}, IN_LOCK_STRIPE_OPTIONS);
      } catch (err) {
        const now = await stripe.checkout.sessions.retrieve(s.id, {}, IN_LOCK_STRIPE_OPTIONS);
        if (now.status === "complete") return { kind: "already_subscribed" } as const;
        if (now.status === "open") throw err;
      }
    }
    // One page is enough: an account has one live subscription, plus a few ended ones at most.
    const subs = await stripe.subscriptions.list({ customer: params.customer, status: "all", limit: 100 }, IN_LOCK_STRIPE_OPTIONS);
    if (subs.data.some((sub) => ACCESS.has(sub.status))) return { kind: "already_subscribed" } as const;
    return { kind: "created", session: await stripe.checkout.sessions.create(params, IN_LOCK_STRIPE_OPTIONS) } as const;
  });
}
