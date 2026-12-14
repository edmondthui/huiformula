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

/** Max sites included in the plan; null = unlimited (Agency pays per extra site). */
export function siteLimit(plan: PlanId): number | null {
  return PLANS[plan].unlimitedSites ? null : PLANS[plan].includedSites;
}

/** Billable extra-site quantity: Agency sites beyond the 10 included. */
export function extraSitesFor(plan: PlanId, activeSites: number): number {
  return plan === "agency" ? Math.max(0, activeSites - PLANS.agency.includedSites) : 0;
}
