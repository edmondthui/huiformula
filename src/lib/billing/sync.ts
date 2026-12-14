import { and, eq, isNull, sql } from "drizzle-orm";
import type Stripe from "stripe";
import type { Db } from "@/lib/db/client";
import { billingCustomers, stripeEvents, subscriptions, user } from "@/lib/db/schema";
import type { sendEmail } from "@/lib/email/send";
import { chargeAlertEmail, paymentFailedEmail, type Email } from "@/lib/billing/notify";
import { planFromLookupKey, type Interval, type PlanId } from "@/lib/billing/plans";
import { enforceSiteLimit, syncAgencyExtraSites } from "@/lib/billing/site-limit";
import { getStripe } from "@/lib/billing/stripe";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** A subscription with no item whose Price lookup key maps to a HUI plan. Thrown so the webhook 500s and Stripe retries. */
export class UnknownPriceError extends Error {
  override name = "UnknownPriceError";
  constructor(subscriptionId: string) {
    super(`Subscription ${subscriptionId} has no item with a known HUI price`);
  }
}

export type SubscriptionMirror = {
  id: string;
  status: string;
  plan: PlanId;
  interval: Interval;
  extraSites: number;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  cancelAt: Date | null;
};

const idOf = (ref: string | { id: string } | null | undefined): string | null => (ref == null ? null : typeof ref === "string" ? ref : ref.id);

const errName = (err: unknown): string => (err instanceof Error ? err.name : "unknown");

/**
 * The local row for a Stripe subscription. Plan and interval come from the base item's
 * `price.lookup_key`; `extraSites` is the quantity of the `agency_extra_site` item (0 if none).
 * `current_period_end` lives on subscription items in current API versions; we read it from the
 * base item (all items of one subscription share the billing period).
 */
export function mirrorFromSubscription(sub: Stripe.Subscription): SubscriptionMirror {
  let base: { plan: PlanId; interval: Interval; item: Stripe.SubscriptionItem } | null = null;
  let extraSites = 0;
  for (const item of sub.items.data) {
    const mapped = item.price.lookup_key ? planFromLookupKey(item.price.lookup_key) : null;
    if (!mapped) continue;
    if (mapped.plan === "agency_extra_site") extraSites += item.quantity ?? 0;
    else base ??= { plan: mapped.plan, interval: mapped.interval, item };
  }
  if (!base) throw new UnknownPriceError(sub.id);
  return {
    id: sub.id,
    status: sub.status,
    plan: base.plan,
    interval: base.interval,
    extraSites,
    currentPeriodEnd: base.item.current_period_end ? new Date(base.item.current_period_end * 1000) : null,
    // Newer Portal and API flows schedule the cancellation with `cancel_at` instead of the flag.
    cancelAtPeriodEnd: sub.cancel_at_period_end || sub.cancel_at != null,
    cancelAt: sub.cancel_at != null ? new Date(sub.cancel_at * 1000) : null,
  };
}

/**
 * Writes Stripe's subscription into the local mirror. The account comes from the Stripe object
 * graph (subscription.customer -> billing_customers); `metadata.accountId` is only a fallback,
 * and when used the customer link is stored. Returns null (and logs) when no account resolves:
 * a later event (e.g. checkout.session.completed) links the customer and re-applies.
 */
export async function applySubscription(db: Db, sub: Stripe.Subscription, now: Date = new Date()): Promise<{ accountId: string } | null> {
  const customerId = idOf(sub.customer);
  const [linked] = customerId
    ? await db.select({ accountId: billingCustomers.accountId }).from(billingCustomers).where(eq(billingCustomers.stripeCustomerId, customerId))
    : [];
  const fallback = sub.metadata?.accountId?.trim() || null;
  const accountId = linked?.accountId ?? fallback;
  if (!accountId) {
    console.warn(`stripe: no account for subscription ${sub.id}; waiting for checkout to link the customer`);
    return null;
  }

  const mirror = mirrorFromSubscription(sub);

  if (!linked && customerId) {
    const [inserted] = await db
      .insert(billingCustomers)
      .values({ accountId, stripeCustomerId: customerId })
      .onConflictDoNothing()
      .returning({ accountId: billingCustomers.accountId });
    if (!inserted) console.warn(`stripe: account for subscription ${sub.id} is already linked to another customer`);
  }

  await db
    .insert(subscriptions)
    .values({ ...mirror, accountId, updatedAt: now })
    .onConflictDoUpdate({
      target: subscriptions.id,
      set: {
        accountId,
        status: mirror.status,
        plan: mirror.plan,
        interval: mirror.interval,
        extraSites: mirror.extraSites,
        currentPeriodEnd: mirror.currentPeriodEnd,
        cancelAtPeriodEnd: mirror.cancelAtPeriodEnd,
        cancelAt: mirror.cancelAt,
        updatedAt: now,
      },
    });
  await enforceSiteLimit(db, accountId);
  return { accountId };
}

export type StripeEventDeps = {
  retrieveSubscription(id: string): Promise<Stripe.Subscription>;
  /** Used to find the customer behind a dispute / early fraud warning (they carry only a charge id). Optional: without it the alert says "not linked". */
  retrieveCharge?(id: string): Promise<Stripe.Charge>;
  sendEmail: typeof sendEmail;
  now: Date;
  /** Sets the Agency extra-site quantity after commit. Defaults to `syncAgencyExtraSites` with the app's Stripe client. */
  syncExtraSites?(accountId: string): Promise<void>;
};

/**
 * Emails queued during the transaction and sent only after it commits. `paymentClaim` is the
 * `payment_failed_notified_at` value this email claimed; it is cleared again if the send fails.
 */
type Outbox = { email: Email; paymentClaim?: { subscriptionId: string; at: Date } }[];

/** Accounts whose Agency extra-site quantity must be re-synced once the transaction commits. */
type ExtraSiteQueue = Set<string>;

/**
 * Re-fetches the subscription from Stripe and applies it, holding a per-subscription advisory
 * lock for the rest of the transaction. The fetch happens after the lock, so whichever event
 * commits last wrote the newest Stripe state: delivery order and payload contents never matter.
 */
async function refetchAndApply(tx: Tx, subscriptionId: string, deps: StripeEventDeps, extraSites: ExtraSiteQueue): Promise<{ accountId: string } | null> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`stripe-sub:${subscriptionId}`}))`);
  const [before] = await tx.select({ plan: subscriptions.plan }).from(subscriptions).where(eq(subscriptions.id, subscriptionId));
  const sub = await deps.retrieveSubscription(subscriptionId);
  const applied = await applySubscription(tx, sub, deps.now);
  if (applied) {
    // On (or just off) Agency the extra-site quantity may now be wrong: an upgrade resumed paused
    // sites, or a leftover extra-site item still bills. Fixed after commit, not by the nightly sweep.
    const after = mirrorFromSubscription(sub);
    if (after.plan === "agency" || after.extraSites > 0 || before?.plan === "agency") extraSites.add(applied.accountId);
  }
  return applied;
}

/** The subscription behind an invoice: `invoice.parent.subscription_details.subscription` (the top-level `invoice.subscription` is gone in current API versions). */
function invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  return idOf(invoice.parent?.subscription_details?.subscription);
}

async function accountForCustomer(tx: Tx, customerId: string | null): Promise<string | null> {
  if (!customerId) return null;
  const [row] = await tx.select({ accountId: billingCustomers.accountId }).from(billingCustomers).where(eq(billingCustomers.stripeCustomerId, customerId));
  return row?.accountId ?? null;
}

async function queueChargeAlert(
  tx: Tx,
  outbox: Outbox,
  deps: StripeEventDeps,
  eventType: string,
  objectId: string,
  charge: string | Stripe.Charge,
): Promise<void> {
  let customerId: string | null = typeof charge === "string" ? null : idOf(charge.customer);
  if (typeof charge === "string" && deps.retrieveCharge) {
    try {
      customerId = idOf((await deps.retrieveCharge(charge)).customer);
    } catch (err) {
      // The alert still goes out, just without the account.
      console.warn(`stripe: could not load charge for ${eventType}: ${errName(err)}`);
    }
  }
  const accountId = await accountForCustomer(tx, customerId);
  outbox.push({ email: chargeAlertEmail({ eventType, chargeId: idOf(charge), accountId, objectId }) });
}

async function applyEvent(tx: Tx, event: Stripe.Event, deps: StripeEventDeps, outbox: Outbox, extraSites: ExtraSiteQueue): Promise<void> {
  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object;
      const accountId = session.client_reference_id;
      const customerId = idOf(session.customer);
      if (accountId && customerId) {
        await tx.insert(billingCustomers).values({ accountId, stripeCustomerId: customerId }).onConflictDoNothing();
        const [row] = await tx.select().from(billingCustomers).where(eq(billingCustomers.accountId, accountId));
        if (row && row.stripeCustomerId !== customerId) console.warn(`stripe: checkout ${session.id} used a different customer than the account's linked one`);
      }
      const subscriptionId = idOf(session.subscription);
      if (subscriptionId) await refetchAndApply(tx, subscriptionId, deps, extraSites);
      return;
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed":
      await refetchAndApply(tx, event.data.object.id, deps, extraSites);
      return;
    case "invoice.paid": {
      const subscriptionId = invoiceSubscriptionId(event.data.object);
      if (!subscriptionId) return;
      await refetchAndApply(tx, subscriptionId, deps, extraSites);
      // The failure streak is over; the next failure emails again.
      await tx.update(subscriptions).set({ paymentFailedNotifiedAt: null }).where(eq(subscriptions.id, subscriptionId));
      return;
    }
    case "invoice.payment_failed": {
      const subscriptionId = invoiceSubscriptionId(event.data.object);
      if (!subscriptionId) return;
      const applied = await refetchAndApply(tx, subscriptionId, deps, extraSites);
      if (!applied) return;
      const [claimed] = await tx
        .update(subscriptions)
        .set({ paymentFailedNotifiedAt: deps.now })
        .where(and(eq(subscriptions.id, subscriptionId), isNull(subscriptions.paymentFailedNotifiedAt)))
        .returning({ id: subscriptions.id });
      if (!claimed) return;
      const [owner] = await tx.select({ email: user.email }).from(user).where(eq(user.id, applied.accountId));
      if (!owner) return;
      outbox.push({ email: paymentFailedEmail(owner.email), paymentClaim: { subscriptionId, at: deps.now } });
      return;
    }
    case "charge.refunded":
      await queueChargeAlert(tx, outbox, deps, event.type, event.data.object.id, event.data.object);
      return;
    case "charge.dispute.created":
    case "radar.early_fraud_warning.created":
      await queueChargeAlert(tx, outbox, deps, event.type, event.data.object.id, event.data.object.charge);
      return;
    default:
      return;
  }
}

/**
 * Handles one verified Stripe event exactly once. The `stripe_events` row and all mirror writes
 * share one transaction: a duplicate id is a no-op, and a failure rolls the row back so Stripe's
 * retry is handled. Emails are collected during the transaction and sent only after it commits;
 * a send failure is logged (the event stays handled) and releases the payment-failed claim so the
 * next failure in the streak tries again.
 *
 * Also after commit: when the subscription is (or just stopped being) Agency, the extra-site
 * quantity is synced with Stripe. That sync takes its own lock and transaction, so it must never
 * run inside the webhook's; its failure is logged (error name only) and the event stays handled,
 * since the nightly sweep repairs it.
 */
export async function handleStripeEvent(db: Db, event: Stripe.Event, deps: StripeEventDeps): Promise<void> {
  const outbox: Outbox = [];
  const extraSites: ExtraSiteQueue = new Set();
  await db.transaction(async (tx) => {
    const [fresh] = await tx
      .insert(stripeEvents)
      .values({ id: event.id, type: event.type, receivedAt: deps.now })
      .onConflictDoNothing()
      .returning({ id: stripeEvents.id });
    if (!fresh) return;
    await applyEvent(tx, event, deps, outbox, extraSites);
  });
  for (const item of outbox) {
    try {
      await deps.sendEmail(item.email);
    } catch (err) {
      console.warn(`stripe: billing email failed: ${errName(err)}`);
      const claim = item.paymentClaim;
      if (claim) {
        await db
          .update(subscriptions)
          .set({ paymentFailedNotifiedAt: null })
          .where(and(eq(subscriptions.id, claim.subscriptionId), eq(subscriptions.paymentFailedNotifiedAt, claim.at)))
          .catch((e: unknown) => console.warn(`stripe: could not release the payment email claim: ${errName(e)}`));
      }
    }
  }
  const syncExtraSites = deps.syncExtraSites ?? ((accountId: string) => syncAgencyExtraSites(db, accountId, { stripe: getStripe() }));
  for (const accountId of extraSites) {
    try {
      await syncExtraSites(accountId);
    } catch (err) {
      console.error(`stripe: agency extra-site sync after webhook failed: ${errName(err)}`);
    }
  }
}
