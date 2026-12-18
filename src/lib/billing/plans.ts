export type PlanId = "starter" | "pro" | "agency";
export type Interval = "month" | "year";
type KeyedPlan = PlanId | "agency_extra_site";

/** Badge and notice for a site paused because the account is over its plan's site limit. */
export const PAUSED_SITE_LABEL = "Paused: over your plan's site limit";

/** Site cap for beta emails (no Stripe subscription). */
export const BETA_MAX_SITES = 10;

export const PLANS: Record<
  PlanId,
  { name: string; monthlyCents: number; annualCents: number; includedSites: number; unlimitedSites: boolean; articlesPerSite: number }
> = {
  starter: { name: "Starter", monthlyCents: 4900, annualCents: 49000, includedSites: 1, unlimitedSites: false, articlesPerSite: 8 },
  pro: { name: "Pro", monthlyCents: 12900, annualCents: 129000, includedSites: 5, unlimitedSites: false, articlesPerSite: 20 },
  agency: { name: "Agency", monthlyCents: 27900, annualCents: 279000, includedSites: 10, unlimitedSites: true, articlesPerSite: 30 },
};

/** Agency charges this per site beyond the 10 included. */
export const EXTRA_SITE_CENTS = { month: 1900, year: 19000 } as const;

/** Done-for-you "from" price per site per month (sold by call, not through checkout). */
export const DONE_FOR_YOU_FROM_CENTS = 79900;

const KEYED: KeyedPlan[] = ["starter", "pro", "agency", "agency_extra_site"];

/** Stripe Price lookup key, e.g. `hui_pro_monthly`, `hui_agency_extra_site_annual`. */
export function lookupKey(plan: KeyedPlan, interval: Interval): string {
  return `hui_${plan}_${interval === "month" ? "monthly" : "annual"}`;
}

export function planFromLookupKey(key: string): { plan: KeyedPlan; interval: Interval } | null {
  for (const plan of KEYED) {
    for (const interval of ["month", "year"] as const) {
      if (lookupKey(plan, interval) === key) return { plan, interval };
    }
  }
  return null;
}

/** The parts of a Stripe Price that `planFromPrice` reads (the product only when expanded). */
export type PriceLike = {
  lookup_key?: string | null;
  product?: string | { deleted?: unknown; metadata?: Record<string, string> | null } | null;
  recurring?: { interval?: string } | null;
};

/**
 * Params for every `subscriptions.retrieve` whose items are mapped with `planFromPrice`: expands
 * each item's product so its `hui_product` metadata is readable.
 */
export const SUBSCRIPTION_RETRIEVE_PARAMS = { expand: ["items.data.price.product"] };

/**
 * Plan and interval of a subscription item's price. First from the price's product (metadata
 * `hui_product`, as catalog setup sets it) and the price's recurring interval, so a price that lost
 * its lookup key (setup moved the key to a new price) still maps for the subscribers left on it;
 * then from the lookup key. Null when neither is a HUI plan.
 */
export function planFromPrice(price: PriceLike): { plan: KeyedPlan; interval: Interval } | null {
  const product = price.product;
  const key = product && typeof product === "object" && product.deleted !== true ? product.metadata?.hui_product : undefined;
  const interval = price.recurring?.interval;
  if (key && (KEYED as string[]).includes(key) && (interval === "month" || interval === "year")) return { plan: key as KeyedPlan, interval };
  return price.lookup_key ? planFromLookupKey(price.lookup_key) : null;
}

/** Max sites included in the plan; null = unlimited (Agency pays per extra site). */
export function siteLimit(plan: PlanId): number | null {
  return PLANS[plan].unlimitedSites ? null : PLANS[plan].includedSites;
}

/** Billable extra-site quantity: Agency sites beyond the 10 included. */
export function extraSitesFor(plan: PlanId, activeSites: number): number {
  return plan === "agency" ? Math.max(0, activeSites - PLANS.agency.includedSites) : 0;
}

/** Rank for comparing tiers (upgrade vs downgrade). */
export const PLAN_RANK: Record<PlanId, number> = { starter: 1, pro: 2, agency: 3 };

const PLAN_IDS: PlanId[] = ["starter", "pro", "agency"];

/** A stored or reported tier (`starter`, `pro`, `agency`, exactly); anything else, or none, is Starter so a paying store is never locked out. */
export function tierOrStarter(value: string | null): PlanId {
  return value !== null && Object.hasOwn(PLAN_RANK, value) ? (value as PlanId) : "starter";
}

/** The Billing API's `AppPricingInterval` values HUI charges at. */
export type ShopifyChargeInterval = "EVERY_30_DAYS" | "ANNUAL";

const CHARGE_INTERVAL: Record<Interval, ShopifyChargeInterval> = { month: "EVERY_30_DAYS", year: "ANNUAL" };

/** The Billing API's `AppSubscriptionReplacementBehavior`. */
export type ShopifyReplacementBehavior = "STANDARD" | "APPLY_IMMEDIATELY" | "APPLY_ON_NEXT_BILLING_CYCLE";

/** A tier and how often it is billed; the interval is null when Shopify's answer had none HUI knows. */
export type PlanLevel = { plan: PlanId; interval: Interval | null };

/**
 * Whether moving a Shopify charge from `from` to `to` is a downgrade (it waits for the end of the
 * cycle): a lower tier at any interval, or the same tier from annual to monthly. An unknown
 * interval is never a downgrade by interval.
 */
export function isShopifyDowngrade(from: PlanLevel, to: PlanLevel): boolean {
  if (PLAN_RANK[to.plan] !== PLAN_RANK[from.plan]) return PLAN_RANK[to.plan] < PLAN_RANK[from.plan];
  return from.interval === "year" && to.interval === "month";
}

/**
 * Whether Shopify waits for the end of `from`'s cycle before it bills `to` (shopify.dev):
 * `APPLY_ON_NEXT_BILLING_CYCLE` always, `APPLY_IMMEDIATELY` never, `STANDARD` from an annual plan to
 * any 30-day one and to a cheaper annual one.
 */
export function shopifyDefers(behavior: ShopifyReplacementBehavior, from: PlanLevel, to: PlanLevel): boolean {
  if (behavior !== "STANDARD") return behavior === "APPLY_ON_NEXT_BILLING_CYCLE";
  return from.interval === "year" && (to.interval !== "year" || PLANS[to.plan].annualCents < PLANS[from.plan].annualCents);
}

/** Whether Shopify hasn't billed the store's active charge yet at `now`. */
export function billsLater(row: { billingBillsFrom: Date | null }, now: Date): boolean {
  return row.billingBillsFrom !== null && row.billingBillsFrom.getTime() > now.getTime();
}

/** Subscription statuses that grant paid access (`past_due` = Stripe is still retrying the card). */
export const ACCESS_STATUSES = ["active", "trialing", "past_due"] as const;

/** One store's plan as a change of plan is compared with it (`storePlanState`). */
export type ShopifyPlanState = {
  /** The store's active charge, as last stored. */
  live: PlanLevel | null;
  /** The store's unexpired remainder: paid time left. */
  kept: PlanLevel | null;
  /** True while Shopify hasn't billed the live charge yet (it waits for the charge it replaced to run out). */
  unbilled?: boolean;
};

/** What choosing a plan does (`shopifyPlanMove`). */
export type ShopifyPlanMove =
  /** Already the store's charge. */
  | { when: "current" }
  /** Already the plan a waiting change moves to. */
  | { when: "scheduled" }
  /** Starts when the paid cycle ends; until then the account keeps `keeps`. */
  | { when: "cycle_end"; behavior: "APPLY_ON_NEXT_BILLING_CYCLE"; keeps: PlanId }
  /** Refused: the change to `to` already waits for the paid time to end. */
  | { when: "locked"; to: PlanLevel; from: PlanLevel }
  /** Starts, and is charged, on approval. `forfeits`: the tier whose paid time left is not credited. */
  | { when: "now"; behavior: "STANDARD" | "APPLY_IMMEDIATELY"; forfeits: PlanId | null };

/** Why a change waits (`locked`): what the server answers and the picker shows. Names the interval when only that changes. */
export const shopifyPlanLockedMessage = ({ from, to }: { from: PlanLevel; to: PlanLevel }, date: string) => {
  const billed = from.plan === to.plan && to.interval ? `, billed ${to.interval === "year" ? "annually" : "monthly"}` : "";
  return `Your plan changes to ${PLANS[to.plan].name} on ${date}${billed}. You can choose another plan then.`;
};

const sameLevel = (a: PlanLevel, b: PlanLevel) => a.plan === b.plan && a.interval === b.interval;

/**
 * What choosing `target` does to a store's plan (rulings R17 and R18): the one rule behind the
 * charge HUI creates and what the picker says about it. The choice is compared with the better of
 * the live charge and the store's remainder (tier, then annual over monthly). Above it, or with no
 * live charge, it starts now. At or below it, the new charge waits for the end of the cycle; while
 * the live charge is itself such a change, waiting for the remainder to end, it is refused (ruling
 * R26). Shopify would start it at the end of the live charge's own period, counted from its approval:
 * inside the paid time, or after it, with the plan unpaid in between.
 *
 * A live charge Shopify hasn't billed yet (`unbilled`) waits too, whatever its tier (an old page
 * approved late can be a higher one). With no paid time left beside it, nothing is paid for now, so
 * any other plan starts now.
 *
 * Shopify's `STANDARD` defers annual to 30-day at any price, so a higher tier from annual to
 * monthly asks for `APPLY_IMMEDIATELY` (the unused annual value is subtracted, any excess credited).
 */
export function shopifyPlanMove({ live, kept, unbilled = false }: ShopifyPlanState, target: { plan: PlanId; interval: Interval }): ShopifyPlanMove {
  if (!live) return { when: "now", behavior: "STANDARD", forfeits: kept && isShopifyDowngrade(target, kept) ? kept.plan : null };
  const waiting = kept !== null && (unbilled || isShopifyDowngrade(kept, live));
  if (sameLevel(live, target)) return { when: waiting || unbilled ? "scheduled" : "current" };
  // Never a behavior under which Shopify would wait for the live charge's cycle.
  const now = shopifyDefers("STANDARD", live, target) ? "APPLY_IMMEDIATELY" : "STANDARD";
  if (unbilled && !kept) return { when: "now", behavior: now, forfeits: null };
  const baseline = waiting ? kept : live;
  if (sameLevel(baseline, target) || isShopifyDowngrade(baseline, target)) {
    if (waiting) return { when: "locked", to: live, from: baseline };
    return { when: "cycle_end", behavior: "APPLY_ON_NEXT_BILLING_CYCLE", keeps: live.plan };
  }
  return { when: "now", behavior: baseline.interval === "year" && target.interval === "month" ? "APPLY_IMMEDIATELY" : now, forfeits: kept?.plan ?? null };
}

function chargeName(plan: PlanId, interval: Interval): string {
  return `HUI ${PLANS[plan].name}${interval === "year" ? " (annual)" : ""}`;
}

/** The Billing API input for a tier and interval (`appSubscriptionCreate`), every value read from PLANS. */
export function shopifyChargeFor(plan: PlanId, interval: Interval): { name: string; amount: string; currencyCode: "USD"; interval: ShopifyChargeInterval } {
  const cents = interval === "month" ? PLANS[plan].monthlyCents : PLANS[plan].annualCents;
  return { name: chargeName(plan, interval), amount: (cents / 100).toFixed(2), currencyCode: "USD", interval: CHARGE_INTERVAL[interval] };
}

/** A Billing API amount (`"129"`, `"129.0"`, `"129.00"`) as whole cents; null for anything else. */
function amountCents(amount: string | null): number | null {
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec((amount ?? "").trim());
  return m ? Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0")) : null;
}

/**
 * Tier and interval of a charge read from Shopify: by name first (`HUI Pro`, `HUI Pro (annual)`,
 * case and surrounding spaces ignored), so a charge approved at an older price still maps; else by
 * its amount (in USD only) and interval matched against a PLANS price; else Starter, not known, so a paying store
 * is never locked out. The interval is from `EVERY_30_DAYS` / `ANNUAL`, else null.
 */
export function planFromShopifyCharge(c: { name: string | null; amount: string | null; currencyCode: string | null; interval: string | null }): { plan: PlanId; interval: Interval | null; known: boolean } {
  const interval: Interval | null = c.interval === "EVERY_30_DAYS" ? "month" : c.interval === "ANNUAL" ? "year" : null;
  const name = (c.name ?? "").trim().toLowerCase();
  const byName = PLAN_IDS.find((id) => name === chargeName(id, "month").toLowerCase() || name === chargeName(id, "year").toLowerCase());
  if (byName) return { plan: byName, interval, known: true };
  const cents = c.currencyCode === "USD" ? amountCents(c.amount) : null;
  const byPrice = interval && cents !== null ? PLAN_IDS.find((id) => (interval === "month" ? PLANS[id].monthlyCents : PLANS[id].annualCents) === cents) : undefined;
  if (byPrice) return { plan: byPrice, interval, known: true };
  return { plan: "starter", interval, known: false };
}

/** Site cap through Shopify: the included sites only (no extra sites on Agency). */
export function shopifySiteLimit(plan: PlanId): number {
  return PLANS[plan].includedSites;
}

/** The three public plans for the Shopify listing, every number read from PLANS. */
export function shopifyListingPlans(): { name: string; handle: string; monthlyUsd: number; yearlyUsd: number; sites: number; articlesPerSite: number }[] {
  return (["starter", "pro", "agency"] as const).map((id) => ({
    name: PLANS[id].name,
    handle: id,
    monthlyUsd: PLANS[id].monthlyCents / 100,
    yearlyUsd: PLANS[id].annualCents / 100,
    sites: PLANS[id].includedSites,
    articlesPerSite: PLANS[id].articlesPerSite,
  }));
}

/** One plan as HUI's plan picker shows it: every number read from PLANS. */
export type PickerPlan = { id: PlanId; name: string; monthlyUsd: number; yearlyUsd: number; sites: number; articlesPerSite: number };

/** The three plans for HUI's plan picker (`/dashboard/billing/plan`), cheapest first. */
export function pickerPlans(): PickerPlan[] {
  return PLAN_IDS.map((id) => ({
    id,
    name: PLANS[id].name,
    monthlyUsd: PLANS[id].monthlyCents / 100,
    yearlyUsd: PLANS[id].annualCents / 100,
    sites: PLANS[id].includedSites,
    articlesPerSite: PLANS[id].articlesPerSite,
  }));
}
