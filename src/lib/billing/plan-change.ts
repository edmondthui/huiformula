import { sql } from "drizzle-orm";
import type Stripe from "stripe";
import type { Db } from "@/lib/db/client";
import { priceFor } from "@/lib/billing/checkout";
import { lookupKey, planFromLookupKey, type Interval, type PlanId } from "@/lib/billing/plans";

export type PlanTarget = { plan: PlanId; interval: Interval };

/** `changed`: Stripe updated. `unchanged`: already on that plan and interval. `fix_payment`: not active/trialing in Stripe. */
export type PlanChangeResult = "changed" | "unchanged" | "fix_payment";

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
 * Moves the account's subscription to `target` with one `subscriptions.update` (never a second
 * subscription). Proration is `always_invoice`: an upgrade is invoiced and charged now, a downgrade
 * becomes credit on the next invoice. Discounts (the founding coupon) are left as they are.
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
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`agency-extra-sites:${args.accountId}`}))`);
    const live = await stripe.subscriptions.retrieve(args.subscriptionId);
    if (idOf(live.customer) !== args.customerId) throw new Error("Subscription does not belong to this account");
    if (live.status !== "active" && live.status !== "trialing") return "fix_payment";
    const items = planChangeItems(live, args.target, args.priceIds);
    if (!items) return "unchanged";
    await stripe.subscriptions.update(args.subscriptionId, { items, proration_behavior: "always_invoice" });
    return "changed";
  });
}
