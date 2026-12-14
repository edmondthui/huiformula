import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type Stripe from "stripe";
import type { Db } from "@/lib/db/client";
import { FOUNDING_COUPON_ID, IN_LOCK_STRIPE_OPTIONS, priceFor } from "@/lib/billing/checkout";
import { lookupKey, planFromPrice, SUBSCRIPTION_RETRIEVE_PARAMS, type Interval, type PlanId } from "@/lib/billing/plans";

export type PlanTarget = { plan: PlanId; interval: Interval };

/**
 * `changed`: Stripe updated. `unchanged`: already on that plan and interval. `fix_payment`: not
 * active/trialing in Stripe. `payment_failed`: an upgrade's payment failed, so nothing changed.
 * `confirming`: the charged update timed out or lost its connection, so whether it applied is not
 * known yet; the webhook mirrors whatever Stripe did.
 */
export type PlanChangeResult = "changed" | "unchanged" | "fix_payment" | "payment_failed" | "confirming";

const RANK: Record<PlanId, number> = { starter: 0, pro: 1, agency: 2 };

/**
 * True when the change is charged now: a higher plan, or monthly to annual (a year is billed at
 * once). These go through Stripe's pending updates so they apply only once paid.
 */
export function isPaidChange(current: PlanTarget, target: PlanTarget): boolean {
  return RANK[target.plan] > RANK[current.plan] || (current.interval === "month" && target.interval === "year");
}

/** The live subscription's base plan and interval. */
function livePlan(live: Stripe.Subscription): PlanTarget {
  for (const item of live.items.data) {
    const mapped = planFromPrice(item.price);
    if (mapped && mapped.plan !== "agency_extra_site") return { plan: mapped.plan, interval: mapped.interval };
  }
  throw new Error(`Subscription ${live.id} has no item with a known HUI price`);
}

const errType = (err: unknown) => (err as { type?: unknown } | null)?.type;
const isCardError = (err: unknown) => errType(err) === "StripeCardError";
/** A timeout or network failure (stripe-node raises both as StripeConnectionError): the outcome is unknown. */
const isConnectionError = (err: unknown) => errType(err) === "StripeConnectionError";

/** Length of the idempotency window for the charged update: a double submit lands in one bucket. */
export const PLAN_CHANGE_KEY_BUCKET_MS = 60_000;

/**
 * Request options for the charged update (and only that call). It creates, finalizes and charges
 * an invoice in one request, which can take several seconds, so it gets 15 s and two retries.
 * The idempotency key is the subscription, the exact items sent and a one-minute bucket: a double
 * submit (or stripe-node's own retry) replays the first response instead of charging twice, while
 * a deliberate retry a minute later (say, after fixing the card) is sent fresh.
 */
export function paidChangeRequestOptions(subscriptionId: string, items: Stripe.SubscriptionUpdateParams.Item[], nowMs: number): Stripe.RequestOptions {
  const digest = createHash("sha256").update(JSON.stringify(items)).digest("hex").slice(0, 32);
  const bucket = Math.floor(nowMs / PLAN_CHANGE_KEY_BUCKET_MS);
  return { timeout: 15_000, maxNetworkRetries: 2, idempotencyKey: `plan-change:${subscriptionId}:${digest}:${bucket}` };
}

/** The plan change's read: item products (for `planFromPrice`) and the subscription's discounts (for the founding coupon). */
const PLAN_CHANGE_RETRIEVE_PARAMS = { expand: [...SUBSCRIPTION_RETRIEVE_PARAMS.expand, "discounts"] };

const couponOf = (d: string | Stripe.Discount): string | null => (typeof d === "string" ? null : idOf(d.source?.coupon ?? null));

/** True when the subscription carries the Founding Agency discount (needs `discounts` expanded). */
export function hasFoundingDiscount(sub: Pick<Stripe.Subscription, "discounts">): boolean {
  return (sub.discounts ?? []).some((d) => couponOf(d) === FOUNDING_COUPON_ID);
}

/**
 * The `discounts` param that drops the Founding Agency discount ("30% off for life, annual only")
 * and keeps any other discount, or undefined when there is nothing to drop. An empty string
 * clears all discounts (Stripe reads an empty array as "leave unchanged").
 */
export function discountsWithoutFounding(sub: Pick<Stripe.Subscription, "discounts">): Stripe.SubscriptionUpdateParams["discounts"] | undefined {
  if (!hasFoundingDiscount(sub)) return undefined;
  const keep = (sub.discounts ?? []).filter((d) => couponOf(d) !== FOUNDING_COUPON_ID).map((d) => ({ discount: typeof d === "string" ? d : d.id }));
  return keep.length > 0 ? keep : "";
}

/**
 * For the owner's billing page: whether their subscription has the founding discount, so the
 * Change plan form can warn that monthly ends it. One bounded read; false when Stripe is slow.
 */
export async function subscriptionHasFoundingDiscount(stripe: Stripe, subscriptionId: string): Promise<boolean> {
  try {
    return hasFoundingDiscount(await stripe.subscriptions.retrieve(subscriptionId, { expand: ["discounts"] }, IN_LOCK_STRIPE_OPTIONS));
  } catch (err) {
    console.warn(`billing: could not read discounts for ${subscriptionId}: ${err instanceof Error ? err.name : "unknown"}`);
    return false;
  }
}

/** Lookup keys whose prices a change to `target` may need. */
export function planChangeLookupKeys(target: PlanTarget): string[] {
  return [lookupKey(target.plan, target.interval), lookupKey("agency_extra_site", target.interval)];
}

/**
 * The `items` for `subscriptions.update` that move a live subscription to `target`, or null when
 * it is already on that plan and interval. Pure.
 * - the base item's price is swapped to the target plan's price;
 * - leaving Agency: every extra-site item is deleted;
 * - on Agency: an extra-site item on the other interval is swapped to the target interval's
 *   extra-site price (its quantity is kept). A missing one is not created here: the webhook's
 *   after-commit extra-site sync sets the quantity once the change (and any unpausing) is mirrored.
 */
export function planChangeItems(live: Stripe.Subscription, target: PlanTarget, priceIds: Record<string, string>): Stripe.SubscriptionUpdateParams.Item[] | null {
  let base: { item: Stripe.SubscriptionItem; plan: PlanId; interval: Interval } | null = null;
  const extras: { item: Stripe.SubscriptionItem; interval: Interval }[] = [];
  for (const item of live.items.data) {
    const mapped = planFromPrice(item.price);
    if (!mapped) continue;
    if (mapped.plan === "agency_extra_site") extras.push({ item, interval: mapped.interval });
    else base ??= { item, plan: mapped.plan, interval: mapped.interval };
  }
  if (!base) throw new Error(`Subscription ${live.id} has no item with a known HUI price`);
  if (base.plan === target.plan && base.interval === target.interval) return null;

  const items: Stripe.SubscriptionUpdateParams.Item[] = [{ id: base.item.id, price: priceFor(priceIds, lookupKey(target.plan, target.interval)) }];
  for (const extra of extras) {
    if (target.plan !== "agency") items.push({ id: extra.item.id, deleted: true });
    else if (extra.interval !== target.interval) items.push({ id: extra.item.id, price: priceFor(priceIds, lookupKey("agency_extra_site", target.interval)) });
  }
  return items;
}

const idOf = (ref: string | { id: string } | null | undefined): string | null => (ref == null ? null : typeof ref === "string" ? ref : ref.id);

/**
 * Moves the account's subscription to `target` in place (never a second subscription). Proration
 * is `always_invoice`: an upgrade is invoiced and charged now, a downgrade becomes credit on the
 * next invoice. Other discounts are left as they are.
 *
 * A change that is charged now (`isPaidChange`) uses `payment_behavior: "pending_if_incomplete"`:
 * Stripe applies it only once the invoice is paid, so a declined card leaves the old plan in place
 * (the subscription comes back with `pending_update` set, which expires on its own) instead of
 * granting the higher plan while past_due. Pending updates can't delete items, and a subscription's
 * items must share one interval, so extra-site items dropped when leaving Agency (Agency monthly to
 * an annual plan) are deleted first, in their own update (a credit, nothing to pay), and the paid
 * update then swaps the base item alone. No update ever leaves two intervals on the subscription.
 * If the paid update then fails, the owner stays on their old plan without the extra-site items:
 * the webhook's extra-site sync adds them back (and enforceSiteLimit settles the sites). A downgrade
 * is one update with Stripe's default payment behavior, deletions included.
 *
 * The Founding Agency discount is annual only: a change to a monthly target removes it (other
 * discounts stay) in a separate update with `proration_behavior: "none"`, after the change itself,
 * so the change's proration credit is still priced at the discounted rate the customer paid.
 * A paid change that comes back pending (declined) keeps it. Annual targets leave every discount
 * as it is.
 *
 * The paid update gets its own idempotency key, a longer timeout and retries
 * (`paidChangeRequestOptions`). If it still times out or loses its connection, the result is
 * `confirming`: the owner is told to refresh, and the webhook mirrors what Stripe did.
 *
 * Reads the live subscription from Stripe (the mirror can lag), under the same per-account lock as
 * `syncAgencyExtraSites` (`agency-extra-sites:<account>`), so a plan change and an extra-site sync
 * never interleave, and a double submit sees the first change and returns `unchanged`. The lock is
 * a transaction-scoped advisory lock: the transaction exists only to carry it (it reads and writes
 * no rows), because Neon's pooled connections can't hold a session lock. The webhook mirrors the
 * result; it pauses/unpauses sites and syncs the extra-site quantity.
 */
export async function changeSubscriptionPlan(
  db: Db,
  stripe: Stripe,
  args: { accountId: string; customerId: string; subscriptionId: string; target: PlanTarget; priceIds: Record<string, string>; now?: () => number },
): Promise<PlanChangeResult> {
  const now = args.now ?? Date.now;
  return db.transaction(async (tx): Promise<PlanChangeResult> => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`agency-extra-sites:${args.accountId}`}))`);
    const live = await stripe.subscriptions.retrieve(args.subscriptionId, PLAN_CHANGE_RETRIEVE_PARAMS, IN_LOCK_STRIPE_OPTIONS);
    if (idOf(live.customer) !== args.customerId) throw new Error("Subscription does not belong to this account");
    if (live.status !== "active" && live.status !== "trialing") return "fix_payment";
    const items = planChangeItems(live, args.target, args.priceIds);
    if (!items) return "unchanged";
    const discounts = args.target.interval === "month" ? discountsWithoutFounding(live) : undefined;
    // After the swap, never with it: Stripe prices a proration with the discounts of the same call,
    // so removing the discount there would credit the unused annual time at full price instead of
    // the 30%-off price the customer paid.
    const dropFoundingDiscount = async () => {
      if (discounts === undefined) return;
      try {
        await stripe.subscriptions.update(args.subscriptionId, { discounts, proration_behavior: "none" }, IN_LOCK_STRIPE_OPTIONS);
      } catch (err) {
        console.error(`billing: removing the founding discount after a change to monthly failed for ${args.subscriptionId}: ${err instanceof Error ? err.name : "unknown"}`);
      }
    };

    if (!isPaidChange(livePlan(live), args.target)) {
      await stripe.subscriptions.update(args.subscriptionId, { items, proration_behavior: "always_invoice" }, IN_LOCK_STRIPE_OPTIONS);
      await dropFoundingDiscount();
      return "changed";
    }

    const deletions = items.filter((i) => i.deleted);
    const paid = items.filter((i) => !i.deleted);
    if (deletions.length > 0) {
      await stripe.subscriptions.update(args.subscriptionId, { items: deletions, proration_behavior: "always_invoice" }, IN_LOCK_STRIPE_OPTIONS);
    }
    let updated: Stripe.Subscription;
    try {
      updated = await stripe.subscriptions.update(
        args.subscriptionId,
        { items: paid, proration_behavior: "always_invoice", payment_behavior: "pending_if_incomplete" },
        paidChangeRequestOptions(args.subscriptionId, paid, now()),
      );
    } catch (err) {
      if (isCardError(err)) return "payment_failed";
      if (isConnectionError(err)) {
        console.warn(`billing: plan change for ${args.subscriptionId} timed out or lost its connection; the webhook will mirror the outcome`);
        return "confirming";
      }
      throw err;
    }
    if (updated.pending_update) return "payment_failed";
    await dropFoundingDiscount();
    return "changed";
  });
}
