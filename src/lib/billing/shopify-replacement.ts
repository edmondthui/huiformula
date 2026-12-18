/**
 * What a newly active Shopify charge replaced: when Shopify first bills it, and the paid time that
 * stays. Pure: it works from what HUI stored and from the charges HUI created, never from a request.
 *
 * Shopify fixes how a charge replaces another when its page is made (`shopify_created_charges`), but
 * applies it to whatever charge is active at the approval, which another page may have changed since.
 * So the recorded behavior is applied to the charge really replaced (`shopifyDefers`).
 *
 * - It waits: the replaced charge keeps its plan to the end of the cycle that was paid for, and the
 *   new one is billed from then. Behind a charge that was still waiting itself, never before that one
 *   would have been billed.
 * - It starts at once: an annual charge leaves nothing (Shopify takes its unused value off the new one,
 *   or credits it), nor does one on the new charge's tier or below. A higher 30-day one keeps its
 *   cycle: Shopify's documentation promises no credit for it.
 * - A charge never billed leaves nothing. With no record of the new charge, it is taken to wait.
 *
 * **Charges HUI missed** (`missed`): approved and replaced before HUI read the store. Shopify says
 * only that they are cancelled, not when they were approved, nor (`currentPeriodEnd` is null then)
 * when their cycle ends. So their cycle is counted from the latest they can have been approved, which is when
 * the active charge was: their plan may stay, and the next one start, too late by the time between the
 * two approvals, never too early. The same approval bounds the stored charge's renewals; when its cycle
 * ended between two unread approvals, HUI can't tell whether it renewed, and takes it that it did.
 *
 * With one missed charge the order is certain: stored, missed, active. With more, the order among
 * them is not known, so each may have come before or after each other one: a charge counts as billed
 * only if it would be in any order, it leaves paid time only if it would whatever came next, and the
 * active charge starts at the latest date any of them gives. When that leaves none of them billed and
 * nothing was stored, one of them was still billed (the first approval had nothing to wait for), so the
 * lowest plan stays to the earliest end among them. Where not giving an
 * unbilled tier and not losing paid time can't both hold, the first wins.
 */
import { billsLater, PLAN_RANK, shopifyDefers, tierOrStarter, type Interval, type PlanId, type PlanLevel, type ShopifyReplacementBehavior } from "./plans";
import { cycleEndAhead, remainderFromStored, rolledCycleEnd } from "./shopify-remainder";

/** A charge HUI created, as recorded. */
export type CreatedCharge = { plan: PlanId; interval: Interval; behavior: ShopifyReplacementBehavior };
type StoredCharge = Parameters<typeof remainderFromStored>[0];
type Left = NonNullable<ReturnType<typeof remainderFromStored>>;
/** A replaced charge: when its own period ends, and when it was to be billed if that was later than its approval. */
type Replaced = PlanLevel & { end: Date | null; billsFrom: Date | null };
/** A charge that replaced another; no behavior: HUI has no record of it. */
type Replacing = PlanLevel & { behavior?: ShopifyReplacementBehavior };

const PERIOD_DAYS: Record<Interval, number> = { month: 30, year: 365 };
const periodMs = (interval: Interval) => PERIOD_DAYS[interval] * 86_400_000;

const waits = (next: Replacing, old: PlanLevel) => next.behavior === undefined || shopifyDefers(next.behavior, old, next);

/** When `next` is first billed if it replaced one of `before`: the latest date any gives; null when on approval. */
function firstBill(next: Replacing, before: Replaced[]): Date | null {
  const ends = before.filter((old) => waits(next, old)).map((old) => Math.max(old.end?.getTime() ?? 0, old.billsFrom?.getTime() ?? 0));
  const latest = Math.max(0, ...ends);
  return latest > 0 ? new Date(latest) : null;
}

/** Whether `old` keeps its paid time whichever of `after` replaced it. */
const keepsTime = (old: PlanLevel, after: Replacing[]) => after.every((next) => waits(next, old) || (old.interval !== "year" && PLAN_RANK[old.plan] > PLAN_RANK[next.plan]));

/**
 * `row`: the store as HUI stored it; `active`: the newly active charge, with the behavior HUI
 * recorded for it. A test charge is never billed: it waits for nothing and leaves nothing (R21).
 */
export function settleReplacement(
  row: StoredCharge,
  missed: CreatedCharge[],
  active: Replacing & { test: boolean; periodEnd: Date | null },
  now: Date,
): { billsFrom: Date | null; left: Left[] } {
  if (active.test) return { billsFrom: null, left: [] };
  // Shopify counts the active charge's period from its approval, the latest the stored or a missed charge can
  // have been replaced. Renewals count only up to then, however much later HUI reads it.
  const approved = active.periodEnd && active.interval ? active.periodEnd.getTime() - periodMs(active.interval) : now.getTime();
  const latest = new Date(Math.min(now.getTime(), approved));
  const end = rolledCycleEnd(row.billingPeriodEnd, row.billingInterval, latest);
  const stored: (Replaced & { left: Left | null })[] =
    row.billingStatus === "active"
      ? [{ plan: tierOrStarter(row.billingPlan), interval: row.billingInterval, end, billsFrom: billsLater(row, latest) ? row.billingBillsFrom : null, left: remainderFromStored({ ...row, billingPeriodEnd: end }, latest) }]
      : [];

  const between = missed.map((m) => ({ ...m, end: new Date(latest.getTime() + periodMs(m.interval)), billsFrom: null as Date | null }));
  const others = (m: (typeof between)[number]) => between.filter((o) => o !== m);
  const firstBills = between.map((m) => firstBill(m, [...stored, ...others(m)]));
  between.forEach((m, i) => (m.billsFrom = firstBills[i]!));
  let paidTo = Infinity;
  if (stored.length === 0 && between.length > 0 && between.every((m) => m.billsFrom)) {
    const first = between.reduce((a, b) => (PLAN_RANK[b.plan] < PLAN_RANK[a.plan] ? b : a));
    first.billsFrom = null;
    paidTo = Math.min(...between.map((m) => m.end.getTime()));
  }

  const left: Left[] = [];
  for (const s of stored) if (s.left && cycleEndAhead(s.left.endsAt, now) && keepsTime(s, between.length > 0 ? between : [active])) left.push(s.left);
  for (const m of between) {
    const endsAt = new Date(Math.min(m.end.getTime(), paidTo));
    if (!m.billsFrom && cycleEndAhead(endsAt, now) && keepsTime(m, [...others(m), active])) left.push({ plan: m.plan, interval: m.interval, endsAt });
  }
  const billsFrom = firstBill(active, between.length > 0 ? between : stored);
  // A first bill already past at this read: the charge is billed like any other.
  return { billsFrom: billsFrom && billsFrom > now ? billsFrom : null, left };
}
