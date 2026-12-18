/**
 * Plan remainders (`shopify_plan_remainders`): time left on a Shopify plan that was paid for. The
 * account keeps the remainder's tier until `endsAt` (spec D4). Every value of a remainder comes
 * from an Admin API answer HUI stored earlier (tier, interval, cycle end), never from a form, a URL
 * or a webhook body. No API request is made for a remainder: after an uninstall there is nothing
 * to ask.
 *
 * Granted after Cancel plan, after an uninstall of the billing store, and for the higher tier kept
 * while an approved downgrade waits for the end of the cycle. A remainder counts only while
 * `endsAt` is in the future (checked on every read), so an ended one gives nothing even before the
 * daily sweep (`sweepEndedRemainders`) deletes it and re-applies the account's site limit.
 *
 * `shop/redact` blanks a remainder's store (`redactRemainders`): the shop column is then null, and
 * Postgres treats nulls as distinct in the unique index on (account, shop), so two redacted rows of
 * one account never collide. Upserts are keyed on a non-null shop only, so a redacted row is never
 * written again.
 */
import { and, eq, inArray, lte, ne } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { shopifyPlanRemainders } from "@/lib/db/schema";
import { errName } from "@/lib/err-name";
import { billsLater, isShopifyDowngrade, PLAN_RANK, tierOrStarter, type Interval, type PlanId, type PlanLevel } from "./plans";
import { enforceSiteLimit } from "./site-limit";

/** A remainder never reaches further ahead than this (a yearly plan's cycle, with a day to spare). */
export const REMAINDER_MAX_MS = 366 * 86_400_000;

/** Whether a stored cycle end can be used: after `now` and at most `REMAINDER_MAX_MS` ahead. */
export function cycleEndAhead(end: Date | null, now: Date): end is Date {
  if (!end) return false;
  const ahead = end.getTime() - now.getTime();
  return ahead > 0 && ahead <= REMAINDER_MAX_MS;
}

/**
 * The remainder a stored installation row would leave: its tier, interval and cycle end. Null
 * unless the row's status is `active`, its tier is one HUI knows, and its cycle end is usable
 * (`cycleEndAhead`). A test charge leaves none (ruling R21), nor does a charge Shopify hasn't billed
 * yet (`billingBillsFrom` ahead): nothing was paid.
 */
export function remainderFromStored(
  row: { billingStatus: string; billingPlan: string | null; billingInterval: Interval | null; billingPeriodEnd: Date | null; billingTest: boolean; billingBillsFrom: Date | null },
  now: Date,
): { plan: PlanId; interval: Interval | null; endsAt: Date } | null {
  if (row.billingStatus !== "active" || row.billingTest || billsLater(row, now)) return null;
  if (row.billingPlan === null || !Object.hasOwn(PLAN_RANK, row.billingPlan)) return null;
  if (!cycleEndAhead(row.billingPeriodEnd, now)) return null;
  return { plan: row.billingPlan as PlanId, interval: row.billingInterval, endsAt: row.billingPeriodEnd };
}

/**
 * When the cycle of a replaced charge ends: its stored end, rolled forward by its own interval (30
 * days, or one calendar year) while that end has passed, because Shopify renewed it since HUI last
 * read it (ruling R24). Null without a stored end or interval, or past `REMAINDER_MAX_MS`.
 */
export function rolledCycleEnd(end: Date | null, interval: Interval | null, now: Date): Date | null {
  if (!end) return null;
  let at = end;
  for (let n = 1; at.getTime() <= now.getTime(); n += 1) {
    if (interval === "month") at = new Date(end.getTime() + n * 30 * 86_400_000);
    else if (interval === "year") {
      at = new Date(end);
      at.setUTCFullYear(end.getUTCFullYear() + n);
    } else return null;
  }
  return cycleEndAhead(at, now) ? at : null;
}

/**
 * Grants the account a remainder for the store, keeping the better: an existing row for the same
 * account and store that has not ended is left as it is when it is on the same tier or a higher one;
 * otherwise the row is written (inserted, or replaced). On the same tier the store's live charge is
 * one that waits for this very remainder to end, as from annual to monthly (a charge paid for on its own has replaced it, see
 * `clearSupersededRemainder`), so nothing past it was paid. Call inside the transaction that decided it.
 */
export async function grantRemainder(
  tx: Db,
  args: { accountId: string; shopDomain: string; shopName: string | null; plan: PlanId; interval: Interval | null; endsAt: Date },
  now: Date,
): Promise<void> {
  // Keyed on a non-null shop only: a redacted row (no shop) is never upserted again.
  if (!args.shopDomain) return;
  const [existing] = await tx
    .select({ plan: shopifyPlanRemainders.plan, endsAt: shopifyPlanRemainders.endsAt })
    .from(shopifyPlanRemainders)
    .where(and(eq(shopifyPlanRemainders.accountId, args.accountId), eq(shopifyPlanRemainders.shopDomain, args.shopDomain)))
    .for("update");
  if (existing && existing.endsAt.getTime() > now.getTime()) {
    if (rankOf(existing.plan) >= PLAN_RANK[args.plan]) return;
  }
  const values = { plan: args.plan, interval: args.interval, endsAt: args.endsAt, shopName: args.shopName, createdAt: now };
  await tx
    .insert(shopifyPlanRemainders)
    .values({ accountId: args.accountId, shopDomain: args.shopDomain, ...values })
    .onConflictDoUpdate({ target: [shopifyPlanRemainders.accountId, shopifyPlanRemainders.shopDomain], set: values });
}

/**
 * Deletes the account's remainders below `level` (a new active charge on it replaces them). One at
 * or above it stays to its end: that time was paid for. Returns whether any was deleted.
 */
export async function clearRemaindersBelow(tx: Db, accountId: string, level: PlanLevel): Promise<boolean> {
  const rows = await tx.select().from(shopifyPlanRemainders).where(eq(shopifyPlanRemainders.accountId, accountId)).for("update");
  const below = rows.filter((r) => isShopifyDowngrade(level, { plan: tierOrStarter(r.plan), interval: r.interval })).map((r) => r.id);
  if (below.length > 0) await tx.delete(shopifyPlanRemainders).where(inArray(shopifyPlanRemainders.id, below));
  return below.length > 0;
}

/**
 * A charge billed on approval (a plan chosen again after a cancel, or one that replaced the live
 * charge at once) covers the store's remainder on its own tier that ends no later: that row is deleted, so
 * a later cancel keeps the new charge's paid time. Returns whether one was.
 */
export async function clearSupersededRemainder(tx: Db, accountId: string, shopDomain: string, charge: { plan: PlanId; periodEnd: Date | null }): Promise<boolean> {
  if (!charge.periodEnd) return false;
  const gone = await tx
    .delete(shopifyPlanRemainders)
    .where(
      and(
        eq(shopifyPlanRemainders.accountId, accountId),
        eq(shopifyPlanRemainders.shopDomain, shopDomain),
        eq(shopifyPlanRemainders.plan, charge.plan),
        lte(shopifyPlanRemainders.endsAt, charge.periodEnd),
      ),
    )
    .returning({ id: shopifyPlanRemainders.id });
  return gone.length > 0;
}

/**
 * The store was linked to a site of `accountId`: every remainder other accounts hold for that store
 * is deleted (the store's paid time belonged to the account it was linked to). The linking
 * account's own remainder for the store stays. Returns the other accounts, for `enforceSiteLimit`
 * once the caller has committed.
 */
export async function clearRemaindersForLink(tx: Db, shopDomain: string, accountId: string): Promise<string[]> {
  if (!shopDomain) return [];
  const gone = await tx
    .delete(shopifyPlanRemainders)
    .where(and(eq(shopifyPlanRemainders.shopDomain, shopDomain), ne(shopifyPlanRemainders.accountId, accountId)))
    .returning({ accountId: shopifyPlanRemainders.accountId });
  return [...new Set(gone.map((g) => g.accountId))];
}

/**
 * `shop/redact`: blanks the store's domain and name on every remainder for it. The tier and the end
 * date stay, so the account keeps what it paid for.
 */
export async function redactRemainders(tx: Db, shopDomain: string): Promise<void> {
  if (!shopDomain) return;
  await tx.update(shopifyPlanRemainders).set({ shopDomain: null, shopName: null }).where(eq(shopifyPlanRemainders.shopDomain, shopDomain));
}

/**
 * The daily sweep: for each account with a remainder that has ended (`endsAt <= now`), deletes it
 * and re-applies the account's site limit (this is also what lowers the tier at the end of a
 * downgrade's cycle: the newest sites over the new limit pause, none are deleted). Both commit
 * together per account, so a failure (logged, error name only) keeps that account's ended row,
 * which grants nothing, for the next run, and the rest go on.
 */
export async function sweepEndedRemainders(db: Db, now: Date): Promise<{ ended: number; failed: number }> {
  const due = await db.selectDistinct({ accountId: shopifyPlanRemainders.accountId }).from(shopifyPlanRemainders).where(lte(shopifyPlanRemainders.endsAt, now));
  let ended = 0;
  let failed = 0;
  for (const { accountId } of due) {
    try {
      ended += await db.transaction(async (tx) => {
        const gone = await tx
          .delete(shopifyPlanRemainders)
          .where(and(eq(shopifyPlanRemainders.accountId, accountId), lte(shopifyPlanRemainders.endsAt, now)))
          .returning({ id: shopifyPlanRemainders.id });
        await enforceSiteLimit(tx as unknown as Db, accountId);
        return gone.length;
      });
    } catch (err) {
      failed += 1;
      console.error(`shopify remainder sweep: site limit failed: ${errName(err)}`);
    }
  }
  return { ended, failed };
}

function rankOf(plan: string): number {
  return Object.hasOwn(PLAN_RANK, plan) ? PLAN_RANK[plan as PlanId] : 0;
}
