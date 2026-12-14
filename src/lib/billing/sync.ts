import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type Stripe from "stripe";
import type { Db } from "@/lib/db/client";
import { billingCustomers, stripeEvents, subscriptions, user } from "@/lib/db/schema";
import type { sendEmail } from "@/lib/email/send";
import { IN_LOCK_STRIPE_OPTIONS } from "@/lib/billing/checkout";
import { chargeAlertEmail, customerLinkAlertEmail, paymentFailedEmail, type CustomerLinkConflictKind, type Email } from "@/lib/billing/notify";
import { planFromPrice, SUBSCRIPTION_RETRIEVE_PARAMS, type Interval, type PlanId } from "@/lib/billing/plans";
import { enforceSiteLimit, syncAgencyExtraSites } from "@/lib/billing/site-limit";
import { getStripe } from "@/lib/billing/stripe";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** A subscription with no item whose Price maps to a HUI plan (by product metadata or lookup key). Thrown so the webhook 500s and Stripe retries. */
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
 * The local row for a Stripe subscription. Plan and interval come from the base item's price
 * (`planFromPrice`: product metadata and recurring interval, else the lookup key); `extraSites` is the quantity of the `agency_extra_site` item (0 if none).
 * `current_period_end` lives on subscription items in current API versions; we read it from the
 * base item (all items of one subscription share the billing period).
 */
export function mirrorFromSubscription(sub: Stripe.Subscription): SubscriptionMirror {
  let base: { plan: PlanId; interval: Interval; item: Stripe.SubscriptionItem } | null = null;
  let extraSites = 0;
  for (const item of sub.items.data) {
    const mapped = planFromPrice(item.price);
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

/** Stripe's customer and our account links disagree. Reported to the operator; never fixed automatically. */
export type CustomerConflict = { kind: CustomerLinkConflictKind; subscriptionId: string | null; accountIds: string[] };

/**
 * Writes Stripe's subscription into the local mirror. The account comes from the Stripe object
 * graph (subscription.customer -> billing_customers); `metadata.accountId` is only a fallback,
 * and when used the customer link is stored. Returns null (and logs) when no account resolves:
 * a later event (e.g. checkout.session.completed) links the customer and re-applies.
 *
 * Conflicts (reported through `onConflict`, never resolved here):
 * - the customer's account and `metadata.accountId` differ: the customer's account wins (the object
 *   graph is the source of truth) and the mirror is written;
 * - the account is found only through metadata but is already linked to a different customer:
 *   nothing is written. A second customer is never linked to an account, and the mirror is not
 *   written either: the account's Portal, plan change and extra-site sync all act on the linked
 *   customer, so a subscription on another customer would grant access that the owner can't
 *   manage and that our own writes would bill to the wrong customer.
 */
export async function applySubscription(
  db: Db,
  sub: Stripe.Subscription,
  now: Date = new Date(),
  onConflict?: (conflict: CustomerConflict) => Promise<void> | void,
): Promise<{ accountId: string } | null> {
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
  if (linked && fallback && linked.accountId !== fallback) {
    console.warn(`stripe: subscription ${sub.id} metadata names account ${fallback}, but its customer is linked to account ${linked.accountId}`);
    await onConflict?.({ kind: "metadata_account_differs", subscriptionId: sub.id, accountIds: [linked.accountId, fallback] });
  }

  const mirror = mirrorFromSubscription(sub);

  if (!linked && customerId) {
    const [current] = await db.select({ customerId: billingCustomers.stripeCustomerId }).from(billingCustomers).where(eq(billingCustomers.accountId, accountId));
    if (current && current.customerId !== customerId) {
      console.warn(`stripe: subscription ${sub.id} names account ${accountId}, which is linked to another customer; not applied`);
      await onConflict?.({ kind: "account_has_other_customer", subscriptionId: sub.id, accountIds: [accountId] });
      return null;
    }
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
  /** Called inside the webhook transaction, under the per-subscription lock: must be bounded (see `stripeEventDeps`). */
  retrieveSubscription(id: string): Promise<Stripe.Subscription>;
  /** Used to find the customer behind a dispute / early fraud warning (they carry only a charge id). Optional: without it the alert says "not linked". */
  retrieveCharge?(id: string): Promise<Stripe.Charge>;
  sendEmail: typeof sendEmail;
  now: Date;
  /** Sets the Agency extra-site quantity after commit. Defaults to `syncAgencyExtraSites` with the app's Stripe client. */
  syncExtraSites?(accountId: string): Promise<void>;
  /** Backoff between operator-alert send attempts. Defaults to a real timer. */
  sleep?(ms: number): Promise<void>;
};

/**
 * The Stripe reads the webhook makes. They run inside its transaction while it holds the
 * per-subscription advisory lock, so each is one 5 s attempt (`IN_LOCK_STRIPE_OPTIONS`); a timeout
 * rolls the event back and the webhook answers 500, so Stripe redelivers it later.
 */
export function stripeEventDeps(stripe: Stripe): Pick<StripeEventDeps, "retrieveSubscription" | "retrieveCharge"> {
  return {
    retrieveSubscription: (id) => stripe.subscriptions.retrieve(id, SUBSCRIPTION_RETRIEVE_PARAMS, IN_LOCK_STRIPE_OPTIONS),
    retrieveCharge: (id) => stripe.charges.retrieve(id, {}, IN_LOCK_STRIPE_OPTIONS),
  };
}

/**
 * An operator alert could not be sent even after retries. The event's `stripe_events` row (and any
 * once-only alert marker) was removed, so the webhook's 500 makes Stripe redeliver the event and the
 * redelivery sends the alert again.
 */
export class OperatorAlertNotSentError extends Error {
  override name = "OperatorAlertNotSentError";
  constructor(eventId: string) {
    super(`Operator alert for ${eventId} was not sent`);
  }
}

/** Waits between operator-alert attempts: 3 attempts in all, inside the webhook request. */
const ALERT_RETRY_DELAYS_MS = [1_000, 4_000];

/** Past this age an event is no longer handed back to Stripe for its alert (Stripe stops retrying after ~3 days). */
const ALERT_REDELIVERY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Emails queued during the transaction and sent only after it commits. `paymentClaim` is the
 * `payment_failed_notified_at` value this email claimed; it is cleared again if the send fails.
 * `alert` marks an operator alert: it is retried, and if it still fails the event is released for
 * redelivery together with its once-only `markers` (rows in `stripe_events`).
 */
type OutboxItem = { email: Email; paymentClaim?: { subscriptionId: string; at: Date }; alert?: { markers: string[] } };
type Outbox = OutboxItem[];

/** Accounts whose Agency extra-site quantity must be re-synced once the transaction commits. */
type ExtraSiteQueue = Set<string>;

/**
 * Re-fetches the subscription from Stripe and applies it, holding a per-subscription advisory
 * lock for the rest of the transaction. The fetch happens after the lock, so whichever event
 * commits last wrote the newest Stripe state: delivery order and payload contents never matter.
 */
async function refetchAndApply(ctx: EventCtx, subscriptionId: string): Promise<{ accountId: string; sub: Stripe.Subscription } | null> {
  const { tx, deps, extraSites } = ctx;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`stripe-sub:${subscriptionId}`}))`);
  const [before] = await tx.select({ plan: subscriptions.plan }).from(subscriptions).where(eq(subscriptions.id, subscriptionId));
  const sub = await deps.retrieveSubscription(subscriptionId);
  const applied = await applySubscription(tx, sub, deps.now, (c) => queueConflictAlert(ctx, c));
  if (applied) {
    // On (or just off) Agency the extra-site quantity may now be wrong: an upgrade resumed paused
    // sites, or a leftover extra-site item still bills. Fixed after commit, not by the nightly sweep.
    const after = mirrorFromSubscription(sub);
    if (after.plan === "agency" || after.extraSites > 0 || before?.plan === "agency") extraSites.add(applied.accountId);
  }
  return applied ? { accountId: applied.accountId, sub } : null;
}

/**
 * True when a failed invoice is a mid-period change (a plan change, or extra sites charged now)
 * that left the subscription in good standing: billing reason `subscription_update`, or the
 * invoice of the subscription's pending update. A declined plan change applies nothing (the owner
 * already saw "card declined" in the app) and its invoice is voided when the pending update
 * expires, so no `invoice.paid` would ever clear the dunning email's claim. If the subscription
 * did go past_due or unpaid, it is a real dunning case and the owner is emailed as usual.
 */
function isPlanChangeFailure(invoice: Stripe.Invoice, sub: Stripe.Subscription): boolean {
  const pendingInvoice = sub.pending_update != null && idOf(sub.latest_invoice) === invoice.id;
  if (invoice.billing_reason !== "subscription_update" && !pendingInvoice) return false;
  return sub.status === "active" || sub.status === "trialing";
}

/** The subscription behind an invoice: `invoice.parent.subscription_details.subscription` (the top-level `invoice.subscription` is gone in current API versions). */
function invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  return idOf(invoice.parent?.subscription_details?.subscription);
}

/** Everything one event's handling shares inside the transaction. */
type EventCtx = { tx: Tx; event: Stripe.Event; deps: StripeEventDeps; outbox: Outbox; extraSites: ExtraSiteQueue };

/**
 * Queues one operator alert per conflict. "Once" holds across events: a marker row
 * `hui_alert:customer_link:<kind>:<subscription or session>` in `stripe_events` (in this transaction) is claimed first,
 * so later events with the same conflict on the same subscription only log (a different kind still alerts). Logs carry ids only.
 */
async function queueConflictAlert(ctx: EventCtx, c: CustomerConflict): Promise<void> {
  const subject = c.subscriptionId ?? idOf(ctx.event.data.object as { id: string });
  const marker = `hui_alert:customer_link:${c.kind}:${subject}`;
  if (ctx.outbox.some((o) => o.alert?.markers.includes(marker))) return;
  const [claimed] = await ctx.tx
    .insert(stripeEvents)
    .values({ id: marker, type: "hui.alert.customer_link", receivedAt: ctx.deps.now })
    .onConflictDoNothing()
    .returning({ id: stripeEvents.id });
  if (!claimed) return;
  // One event can surface two kinds of the same broken link: both are claimed, one alert is sent.
  const sameEvent = ctx.outbox.find((o) => o.alert?.markers.some((m) => m.startsWith("hui_alert:customer_link:") && m.endsWith(`:${subject}`)));
  if (sameEvent) {
    sameEvent.alert!.markers.push(marker);
    return;
  }
  console.warn(`stripe: customer link conflict (${c.kind}) in ${ctx.event.id}: accounts ${c.accountIds.join(", ")}; operator alerted`);
  ctx.outbox.push({
    email: customerLinkAlertEmail({ kind: c.kind, eventId: ctx.event.id, eventType: ctx.event.type, accountIds: c.accountIds }),
    alert: { markers: [marker] },
  });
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
  outbox.push({ email: chargeAlertEmail({ eventType, chargeId: idOf(charge), accountId, objectId }), alert: { markers: [] } });
}

async function applyEvent(ctx: EventCtx): Promise<void> {
  const { tx, event, deps, outbox } = ctx;
  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object;
      const accountId = session.client_reference_id;
      const customerId = idOf(session.customer);
      const subscriptionId = idOf(session.subscription);
      if (accountId && customerId) {
        await tx.insert(billingCustomers).values({ accountId, stripeCustomerId: customerId }).onConflictDoNothing();
        const rows = await tx
          .select()
          .from(billingCustomers)
          .where(or(eq(billingCustomers.accountId, accountId), eq(billingCustomers.stripeCustomerId, customerId)));
        const byCustomer = rows.find((r) => r.stripeCustomerId === customerId);
        const byAccount = rows.find((r) => r.accountId === accountId);
        if (byCustomer && byCustomer.accountId !== accountId) {
          await queueConflictAlert(ctx, { kind: "customer_linked_to_other_account", subscriptionId, accountIds: [accountId, byCustomer.accountId] });
        } else if (byAccount && byAccount.stripeCustomerId !== customerId) {
          await queueConflictAlert(ctx, { kind: "account_has_other_customer", subscriptionId, accountIds: [accountId] });
        }
      }
      if (subscriptionId) await refetchAndApply(ctx, subscriptionId);
      return;
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed":
    // An upgrade paid later (card fixed after a decline) applies through a pending update.
    case "customer.subscription.pending_update_applied":
    case "customer.subscription.pending_update_expired":
      await refetchAndApply(ctx, event.data.object.id);
      return;
    case "invoice.paid": {
      const subscriptionId = invoiceSubscriptionId(event.data.object);
      if (!subscriptionId) return;
      await refetchAndApply(ctx, subscriptionId);
      // The failure streak is over; the next failure emails again.
      await tx.update(subscriptions).set({ paymentFailedNotifiedAt: null }).where(eq(subscriptions.id, subscriptionId));
      return;
    }
    case "invoice.payment_failed": {
      const subscriptionId = invoiceSubscriptionId(event.data.object);
      if (!subscriptionId) return;
      const applied = await refetchAndApply(ctx, subscriptionId);
      if (!applied) return;
      // Neither emails nor claims: a later renewal failure must still email.
      if (isPlanChangeFailure(event.data.object, applied.sub)) return;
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

/** Sends an operator alert, retrying with backoff. True when it went out. */
async function sendAlert(deps: StripeEventDeps, email: Email): Promise<boolean> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      await deps.sendEmail(email);
      return true;
    } catch (err) {
      console.warn(`stripe: operator alert attempt ${attempt + 1} failed: ${errName(err)}`);
      if (attempt >= ALERT_RETRY_DELAYS_MS.length) return false;
      await sleep(ALERT_RETRY_DELAYS_MS[attempt]!);
    }
  }
}

/**
 * Handles one verified Stripe event exactly once. The `stripe_events` row and all mirror writes
 * share one transaction: a duplicate id is a no-op, and a failure rolls the row back so Stripe's
 * retry is handled. Emails are collected during the transaction and sent only after it commits:
 * - a customer email that fails is logged (the event stays handled) and releases the
 *   payment-failed claim so the next failure in the streak tries again;
 * - an operator alert is retried (3 attempts with backoff). If it still fails, the event's row and
 *   the alert's once-only markers are deleted and `OperatorAlertNotSentError` is thrown, so the
 *   webhook answers 500 and Stripe redelivers the event, which sends the alert again. Handling is
 *   idempotent (the subscription is re-fetched; the payment email's claim survives), so the
 *   redelivery only repeats what is safe to repeat. Events older than a day are not handed back
 *   (the failure is logged), so a misconfigured mailer can't keep an event failing until Stripe
 *   disables the endpoint.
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
    await applyEvent({ tx, event, deps, outbox, extraSites });
  });
  const unsentAlerts: OutboxItem[] = [];
  for (const item of outbox) {
    if (item.alert) {
      if (!(await sendAlert(deps, item.email))) unsentAlerts.push(item);
      continue;
    }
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
  if (unsentAlerts.length === 0) return;

  const ageMs = deps.now.getTime() - (event.created ?? 0) * 1000;
  if (ageMs > ALERT_REDELIVERY_MAX_AGE_MS) {
    console.error(`stripe: operator alert for ${event.id} (${event.type}) not sent and the event is over a day old; giving up`);
    return;
  }
  const release = [event.id, ...unsentAlerts.flatMap((a) => a.alert!.markers)];
  try {
    await db.delete(stripeEvents).where(inArray(stripeEvents.id, release));
  } catch (err) {
    console.error(`stripe: operator alert for ${event.id} not sent, and the event could not be released: ${errName(err)}`);
    return;
  }
  throw new OperatorAlertNotSentError(event.id);
}
