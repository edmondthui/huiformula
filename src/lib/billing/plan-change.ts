import { sql } from "drizzle-orm";
import type Stripe from "stripe";
import type { Db } from "@/lib/db/client";
import { IN_LOCK_STRIPE_OPTIONS, priceFor } from "@/lib/billing/checkout";
import { lookupKey, planFromLookupKey, type Interval, type PlanId } from "@/lib/billing/plans";

export type PlanTarget = { plan: PlanId; interval: Interval };

/**
 * `changed`: Stripe updated. `unchanged`: already on that plan and interval. `fix_payment`: not
 * active/trialing in Stripe. `payment_failed`: an upgrade's payment failed, so nothing changed.
 */
export type PlanChangeResult = "changed" | "unchanged" | "fix_payment" | "payment_failed";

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
    const mapped = item.price.lookup_key ? planFromLookupKey(item.price.lookup_key) : null;
    if (mapped && mapped.plan !== "agency_extra_site") return { plan: mapped.plan, interval: mapped.interval };
  }
  throw new Error(`Subscription ${live.id} has no item with a known HUI price`);
}

const isCardError = (err: unknown) => (err as { type?: unknown } | null)?.type === "StripeCardError";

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
    const mapped = item.price.lookup_key ? planFromLookupKey(item.price.lookup_key) : null;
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
 * next invoice. Discounts (the founding coupon) are left as they are.
 *
 * A change that is charged now (`isPaidChange`) uses `payment_behavior: "pending_if_incomplete"`:
 * Stripe applies it only once the invoice is paid, so a declined card leaves the old plan in place
 * (the subscription comes back with `pending_update` set, which expires on its own) instead of
 * granting the higher plan while past_due. Pending updates can't delete items, so the extra-site
 * items dropped when leaving Agency (Agency monthly to an annual plan) are deleted in a second
 * update, only after the paid one applied; if that second call fails, the webhook's extra-site sync
 * removes them. A downgrade is one update with Stripe's default payment behavior, deletions
 * included.
 *
 * Reads the live subscription from Stripe (the mirror can lag), under the same per-account lock as
 * `syncAgencyExtraSites` (`agency-extra-sites:<account>`), so a plan change and an extra-site sync
 * never interleave, and a double submit sees the first change and returns `unchanged`. The webhook
 * mirrors the result; it pauses/unpauses sites and syncs the extra-site quantity.
 */
export async function changeSubscriptionPlan(
  db: Db,
  stripe: Stripe,
  args: { accountId: string; customerId: string; subscriptionId: string; target: PlanTarget; priceIds: Record<string, string> },
): Promise<PlanChangeResult> {
  return db.transaction(async (tx): Promise<PlanChangeResult> => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`agency-extra-sites:${args.accountId}`}))`);
    const live = await stripe.subscriptions.retrieve(args.subscriptionId, {}, IN_LOCK_STRIPE_OPTIONS);
    if (idOf(live.customer) !== args.customerId) throw new Error("Subscription does not belong to this account");
    if (live.status !== "active" && live.status !== "trialing") return "fix_payment";
    const items = planChangeItems(live, args.target, args.priceIds);
    if (!items) return "unchanged";

    if (!isPaidChange(livePlan(live), args.target)) {
      await stripe.subscriptions.update(args.subscriptionId, { items, proration_behavior: "always_invoice" }, IN_LOCK_STRIPE_OPTIONS);
      return "changed";
    }

    const paid = items.filter((i) => !i.deleted);
    const deletions = items.filter((i) => i.deleted);
    let updated: Stripe.Subscription;
    try {
      updated = await stripe.subscriptions.update(
        args.subscriptionId,
        { items: paid, proration_behavior: "always_invoice", payment_behavior: "pending_if_incomplete" },
        IN_LOCK_STRIPE_OPTIONS,
      );
    } catch (err) {
      if (isCardError(err)) return "payment_failed";
      throw err;
    }
    if (updated.pending_update) return "payment_failed";
    if (deletions.length > 0) {
      try {
        await stripe.subscriptions.update(args.subscriptionId, { items: deletions, proration_behavior: "always_invoice" }, IN_LOCK_STRIPE_OPTIONS);
      } catch (err) {
        // The plan did change; the webhook's after-commit extra-site sync deletes the leftover items.
        console.error(`billing: removing extra-site items after a plan change failed: ${err instanceof Error ? err.name : "unknown"}`);
      }
    }
    return "changed";
  });
}
