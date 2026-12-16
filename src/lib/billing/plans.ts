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

/** Shopify plan handle (as set in the Partner Dashboard) to HUI tier. `internal` is our own free plan. */
export const SHOPIFY_PLAN_HANDLES: Record<string, PlanId> = { starter: "starter", pro: "pro", agency: "agency", internal: "agency" };

/** Rank for comparing tiers (upgrade vs downgrade). */
export const PLAN_RANK: Record<PlanId, number> = { starter: 1, pro: 2, agency: 3 };

function normalizeShopifyHandle(handle: string | null | undefined): string {
  return (handle ?? "").trim().toLowerCase().replace(/-(monthly|annual|yearly)$/, "");
}

/** Tier for a Shopify plan handle; anything unknown is Starter so a paying store is never locked out. */
export function planFromShopifyHandle(handle: string | null | undefined): PlanId {
  const key = normalizeShopifyHandle(handle);
  return Object.hasOwn(SHOPIFY_PLAN_HANDLES, key) ? SHOPIFY_PLAN_HANDLES[key] : "starter";
}

export function isKnownShopifyHandle(handle: string | null | undefined): boolean {
  return Object.hasOwn(SHOPIFY_PLAN_HANDLES, normalizeShopifyHandle(handle));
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
