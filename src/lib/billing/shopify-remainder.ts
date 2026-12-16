/**
 * Plan remainders (`shopify_plan_remainders`): time left on a Shopify plan that was paid for. The
 * account keeps the remainder's tier until `endsAt` (spec D4). Every value of a remainder comes
 * from an Admin API answer HUI stored earlier (tier, interval, cycle end), never from a form, a URL
 * or a webhook body.
 *
 * Here: the higher tier kept while an approved downgrade waits for the end of the cycle (Task 7).
 * A remainder counts only while `endsAt` is in the future (checked on every read), so an ended one
 * gives nothing even before a sweep deletes it.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { shopifyPlanRemainders } from "@/lib/db/schema";
import { PLAN_RANK, type Interval, type PlanId } from "./plans";

/** A remainder never reaches further ahead than this (a yearly plan's cycle, with a day to spare). */
export const REMAINDER_MAX_MS = 366 * 86_400_000;

/**
 * The remainder a stored installation row would leave: its tier, interval and cycle end. Null
 * unless the row's status is `active`, its tier is one HUI knows, and its cycle end is after `now`
 * and at most `REMAINDER_MAX_MS` ahead.
 */
export function remainderFromStored(
  row: { billingStatus: string; billingPlan: string | null; billingInterval: Interval | null; billingPeriodEnd: Date | null },
  now: Date,
): { plan: PlanId; interval: Interval | null; endsAt: Date } | null {
  if (row.billingStatus !== "active") return null;
  if (row.billingPlan === null || !Object.hasOwn(PLAN_RANK, row.billingPlan)) return null;
  const end = row.billingPeriodEnd;
  if (!end || Number.isNaN(end.getTime())) return null;
  const ahead = end.getTime() - now.getTime();
  if (ahead <= 0 || ahead > REMAINDER_MAX_MS) return null;
  return { plan: row.billingPlan as PlanId, interval: row.billingInterval, endsAt: end };
}

/**
 * Grants the account a remainder for the store, keeping the better: an existing row for the same
 * account and store that has not ended and has a higher tier is left as it is; otherwise the row
 * is written (inserted, or replaced). Call inside the transaction that decided it.
 */
export async function grantRemainder(
  tx: Db,
  args: { accountId: string; shopDomain: string; shopName: string | null; plan: PlanId; interval: Interval | null; endsAt: Date },
  now: Date,
): Promise<void> {
  const [existing] = await tx
    .select({ plan: shopifyPlanRemainders.plan, endsAt: shopifyPlanRemainders.endsAt })
    .from(shopifyPlanRemainders)
    .where(and(eq(shopifyPlanRemainders.accountId, args.accountId), eq(shopifyPlanRemainders.shopDomain, args.shopDomain)))
    .for("update");
  if (existing && existing.endsAt.getTime() > now.getTime() && rankOf(existing.plan) > PLAN_RANK[args.plan]) return;
  const values = { plan: args.plan, interval: args.interval, endsAt: args.endsAt, shopName: args.shopName, createdAt: now };
  await tx
    .insert(shopifyPlanRemainders)
    .values({ accountId: args.accountId, shopDomain: args.shopDomain, ...values })
    .onConflictDoUpdate({ target: [shopifyPlanRemainders.accountId, shopifyPlanRemainders.shopDomain], set: values });
}

/** Deletes every remainder of the account (a new active charge replaces them). */
export async function clearRemaindersForAccount(tx: Db, accountId: string): Promise<void> {
  await tx.delete(shopifyPlanRemainders).where(eq(shopifyPlanRemainders.accountId, accountId));
}

function rankOf(plan: string): number {
  return Object.hasOwn(PLAN_RANK, plan) ? PLAN_RANK[plan as PlanId] : 0;
}
