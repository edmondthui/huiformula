/**
 * A card plan (Stripe) still live after the account's plan moved to a Shopify charge (spec D2).
 * One plan per account: when the account's live, non-test Shopify charge is on the Stripe plan's
 * tier or above, the Stripe plan is set to end at the end of its period (never cancelled at once,
 * never refunded); a higher Stripe plan stays, and the owner is told to cancel the Shopify charge.
 * Either way the operator is told once per subscription. The Shopify charge is never touched here.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type Stripe from "stripe";
import type { Db } from "@/lib/db/client";
import { sites, stripeEvents, subscriptions } from "@/lib/db/schema";
import { IN_LOCK_STRIPE_OPTIONS } from "@/lib/billing/checkout";
import { ACCESS_STATUSES, currentAccessSubscription, type SubscriptionRow } from "@/lib/billing/entitlement";
import { adminAlertRecipient } from "@/lib/billing/notify";
import { PLAN_RANK, PLANS } from "@/lib/billing/plans";
import { accountShopifyPaidSql, getShopifyAccountPlan, realChargeOf, type ShopifyPayingStore } from "@/lib/billing/shopify-account-plan";
import { escapeHtml } from "@/lib/daily/notify";
import { sendEmail } from "@/lib/email/send";

export type OverlapDeps = { stripe: Stripe; alert: (text: string) => Promise<void>; now?: Date };
export type OverlapResult = "none" | "scheduled" | "kept";

const errName = (err: unknown): string => (err instanceof Error ? err.name : "unknown error");

/** Set to end already (by HUI, the owner in the Portal, or Stripe's `cancel_at`). */
const isEnding = (sub: SubscriptionRow) => sub.cancelAtPeriodEnd || sub.cancelAt != null;

/** The charge that ends a card plan (`realChargeOf`). */
async function liveCharge(db: Db, accountId: string, now: Date): Promise<ShopifyPayingStore | null> {
  const plan = await getShopifyAccountPlan(db, accountId, now);
  return plan && realChargeOf(plan);
}

const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : "unknown");

/** Operator alert text: the account id, both tiers and the Stripe period end only. */
function alertText(result: "scheduled" | "kept", accountId: string, sub: SubscriptionRow, shopify: ShopifyPayingStore, periodEnd: Date | null): string {
  const card = PLANS[sub.plan].name;
  const store = PLANS[shopify.plan].name;
  return result === "scheduled"
    ? `Account ${accountId} now pays for ${store} through Shopify. Its ${card} card plan was set to end at the end of its Stripe period (${day(periodEnd)}). Nothing was refunded.`
    : `Account ${accountId} pays for ${store} through Shopify below its ${card} card plan, which stays (Stripe period ends ${day(periodEnd)}). The owner is asked to cancel the Shopify charge.`;
}

/**
 * Settles one account. `"none"`: no Stripe access subscription, one already ending, or no live,
 * non-test Shopify charge. `"scheduled"`: the Shopify tier is the same or higher, so the Stripe
 * subscription now ends at its period end. `"kept"`: the Stripe tier is higher and stays.
 *
 * Under the advisory lock `billing-overlap:<accountId>` (and the subscription's own `stripe-sub:`
 * lock, so the webhook mirror is never overwritten with older state; the plan is read again once it
 * is held, and a change of plan or ending state leaves the account to the next pass), the once-only alert marker
 * `hui_alert:shopify_overlap:<subscription id>` is claimed first; the Stripe update follows in the
 * same transaction, so a Stripe error rolls the claim back and is thrown. The alert is sent after
 * commit; a failed send releases its marker so the next pass sends it.
 */
export async function settleBillingOverlap(db: Db, accountId: string, deps: OverlapDeps): Promise<OverlapResult> {
  const now = deps.now ?? new Date();
  const settled = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`billing-overlap:${accountId}`}))`);
    const [sub, shopify] = await Promise.all([currentAccessSubscription(tx, accountId), liveCharge(tx, accountId, now)]);
    if (!sub || !shopify || isEnding(sub)) return null;
    const result = PLAN_RANK[shopify.plan] >= PLAN_RANK[sub.plan] ? "scheduled" : "kept";
    if (result === "scheduled") {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`stripe-sub:${sub.id}`}))`);
      // A webhook may have mirrored a plan change or a cancellation while the lock was awaited.
      const fresh = await currentAccessSubscription(tx, accountId);
      if (!fresh || fresh.id !== sub.id || fresh.plan !== sub.plan || isEnding(fresh)) return null;
    }

    const marker = `hui_alert:shopify_overlap:${sub.id}`;
    const [claimed] = await tx
      .insert(stripeEvents)
      .values({ id: marker, type: "hui.alert.shopify_overlap", receivedAt: now })
      .onConflictDoNothing()
      .returning({ id: stripeEvents.id });

    let periodEnd = sub.currentPeriodEnd;
    if (result === "scheduled") {
      const updated = await deps.stripe.subscriptions.update(sub.id, { cancel_at_period_end: true }, IN_LOCK_STRIPE_OPTIONS);
      const cancelAt = updated.cancel_at != null ? new Date(updated.cancel_at * 1000) : null;
      // The webhook mirrors this too; written now so the billing page shows it on the redirect back.
      await tx
        .update(subscriptions)
        .set({ cancelAtPeriodEnd: updated.cancel_at_period_end || cancelAt != null, cancelAt, updatedAt: now })
        .where(eq(subscriptions.id, sub.id));
      periodEnd = cancelAt ?? periodEnd;
    }
    return { result, marker: claimed ? marker : null, text: alertText(result, accountId, sub, shopify, periodEnd) } as const;
  });
  if (!settled) return "none";

  if (settled.marker) {
    console.warn(`billing overlap: card plan ${settled.result} beside a Shopify plan for account ${accountId}; operator alerted`);
    try {
      await deps.alert(settled.text);
    } catch (err) {
      console.error(`billing overlap: operator alert failed (${errName(err)})`);
      await db.delete(stripeEvents).where(eq(stripeEvents.id, settled.marker)).catch(() => undefined);
    }
  }
  return settled.result;
}

/**
 * Every account with a Stripe access subscription not already ending and a Shopify plan, settled
 * one by one; a failure is logged (error name only) and counted, never stops the others.
 */
export async function sweepBillingOverlaps(db: Db, deps: OverlapDeps): Promise<{ scheduled: number; kept: number; failed: number }> {
  const rows = await db
    .selectDistinct({ accountId: sites.accountId })
    .from(sites)
    .innerJoin(subscriptions, eq(subscriptions.accountId, sites.accountId))
    .where(and(inArray(subscriptions.status, [...ACCESS_STATUSES]), eq(subscriptions.cancelAtPeriodEnd, false), accountShopifyPaidSql()))
    .orderBy(sites.accountId);
  const counts = { scheduled: 0, kept: 0, failed: 0 };
  for (const { accountId } of rows) {
    try {
      const result = await settleBillingOverlap(db, accountId, deps);
      if (result !== "none") counts[result] += 1;
    } catch (err) {
      counts.failed += 1;
      console.error(`billing overlap sweep: settle failed (${errName(err)})`);
    }
  }
  return counts;
}

/** The production operator alert: one email to the billing alert recipient, the text only. */
export async function sendOverlapAlert(text: string): Promise<void> {
  await sendEmail({ to: adminAlertRecipient(), subject: "HUI billing alert: card plan beside a Shopify plan", html: `<p>${escapeHtml(text)}</p>` });
}
