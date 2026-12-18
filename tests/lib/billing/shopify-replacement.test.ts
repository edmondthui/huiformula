/** When a newly active charge is first billed and what stays, for charges HUI missed in between (R29). */
import { describe, expect, it } from "vitest";
import { PLAN_RANK, shopifyDefers, type Interval, type PlanId, type ShopifyReplacementBehavior } from "@/lib/billing/plans";
import { settleReplacement, type CreatedCharge } from "@/lib/billing/shopify-replacement";

const DAY = 86_400_000;
const NOW = new Date("2026-12-16T12:00:00Z");
const at = (days: number) => new Date(NOW.getTime() + days * DAY);
const len = (i: Interval) => (i === "year" ? 365 : 30);

const CHARGES: CreatedCharge[] = (["starter", "pro", "agency"] as PlanId[]).flatMap((plan) =>
  (["month", "year"] as Interval[]).flatMap((interval) =>
    (["STANDARD", "APPLY_IMMEDIATELY", "APPLY_ON_NEXT_BILLING_CYCLE"] as ShopifyReplacementBehavior[]).map((behavior) => ({ plan, interval, behavior })),
  ),
);
const NONE = { billingStatus: "none", billingPlan: null, billingInterval: null, billingPeriodEnd: null, billingTest: false, billingBillsFrom: null };
const paid = (plan: PlanId, interval: Interval, end: Date) => ({ ...NONE, billingStatus: "active", billingPlan: plan, billingInterval: interval, billingPeriodEnd: end });
const name = (c: CreatedCharge) => `${c.plan} ${c.interval} ${c.behavior}`;

/** What Shopify bills when the charges are approved in this order, all now: per charge, from and to (null: to no end). */
function bills(start: { plan: PlanId; interval: Interval; end: Date } | null, order: CreatedCharge[]) {
  const out: { rank: number; from: number; to: number }[] = [];
  let live = start ? { ...start, from: 0 } : null;
  for (const c of order) {
    const deferred = live !== null && shopifyDefers(c.behavior, live, c);
    // Replaced at once, an annual charge is credited and one on the new tier or below is taken over; a higher 30-day one keeps its cycle.
    if (live) out.push({ rank: PLAN_RANK[live.plan], from: live.from, to: live.from > NOW.getTime() || (!deferred && (live.interval === "year" || PLAN_RANK[live.plan] <= PLAN_RANK[c.plan])) ? 0 : live.end.getTime() });
    live = { plan: c.plan, interval: c.interval, end: at(len(c.interval)), from: deferred ? live!.end.getTime() : NOW.getTime() };
  }
  out.push({ rank: PLAN_RANK[live!.plan], from: live!.from, to: Infinity });
  return (t: number) => Math.max(0, ...out.filter((b) => b.from <= t && t < b.to).map((b) => b.rank));
}

const DAYS = [0.5, 15, 25, 29, 35, 100, 250, 364, 366, 500];
const given = (r: ReturnType<typeof settleReplacement>, active: CreatedCharge) => (t: number) =>
  Math.max(0, ...r.left.filter((l) => t < l.endsAt.getTime()).map((l) => PLAN_RANK[l.plan]), (r.billsFrom?.getTime() ?? 0) <= t ? PLAN_RANK[active.plan] : 0);

describe("settleReplacement", () => {
  const STARTS = [null, { plan: "starter", interval: "month", end: at(20) }, { plan: "pro", interval: "year", end: at(200) }, { plan: "agency", interval: "month", end: at(20) }] as const;

  it("one missed charge: exactly the tier Shopify is paid for, and never more behind one that was waiting, whatever was stored, missed and approved", () => {
    for (const start of STARTS) for (const m of CHARGES) for (const a of CHARGES) {
      const row = start ? paid(start.plan, start.interval, start.end) : NONE;
      const r = settleReplacement(row, [m], { ...a, test: false, periodEnd: at(len(a.interval)) }, NOW);
      const billed = bills(start, [m, a]);
      for (const d of DAYS) {
        const what = `${start ? `${start.plan} ${start.interval}` : "none"}, ${name(m)}, ${name(a)}, day ${d}`;
        const gives = given(r, a)(at(d).getTime());
        expect(gives, what).toBeLessThanOrEqual(billed(at(d).getTime()));
        // Behind a missed charge that was itself waiting, HUI starts the new plan no earlier than that one's first bill.
        if (!start || !shopifyDefers(m.behavior, start, m)) expect(gives, what).toBe(billed(at(d).getTime()));
      }
    }
  });

  it("two missed charges: never a tier Shopify wouldn't bill in either order", () => {
    for (const start of [null, STARTS[2]]) for (const m of CHARGES) for (const n of CHARGES) for (const a of CHARGES) {
      const row = start ? paid(start.plan, start.interval, start.end) : NONE;
      const r = settleReplacement(row, [m, n], { ...a, test: false, periodEnd: at(len(a.interval)) }, NOW);
      const either = [bills(start, [m, n, a]), bills(start, [n, m, a])];
      for (const d of DAYS) {
        const t = at(d).getTime();
        const low = Math.min(...either.map((b) => b(t)));
        if (given(r, a)(t) > low) expect.fail(`${start ? `${start.plan} ${start.interval}` : "none"}, ${name(m)} + ${name(n)}, ${name(a)}, day ${d}: gives ${given(r, a)(t)}, billed ${low}`);
      }
    }
  });

  it("a missed cycle is counted from the latest approval it can have had: the active charge's own", () => {
    const starter: CreatedCharge = { plan: "starter", interval: "year", behavior: "STANDARD" };
    const r = settleReplacement(NONE, [starter], { plan: "agency", interval: "month", behavior: "STANDARD", test: false, periodEnd: at(25) }, NOW);
    expect(r).toEqual({ billsFrom: at(360), left: [{ plan: "starter", interval: "year", endsAt: at(360) }] });
  });

  it("a test charge waits for nothing and leaves nothing", () => {
    expect(settleReplacement(paid("pro", "year", at(200)), [], { plan: "starter", interval: "month", test: true, periodEnd: at(30) }, NOW)).toEqual({ billsFrom: null, left: [] });
  });
});
