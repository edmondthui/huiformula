import { describe, expect, it } from "vitest";
import {
  BETA_MAX_SITES,
  EXTRA_SITE_CENTS,
  PLANS,
  extraSitesFor,
  lookupKey,
  planFromLookupKey,
  planFromPrice,
  PLAN_RANK,
  isShopifyDowngrade,
  planFromShopifyCharge,
  shopifyChargeFor,
  tierOrStarter,
  shopifyListingPlans,
  shopifySiteLimit,
  siteLimit,
  type Interval,
  type PlanId,
} from "@/lib/billing/plans";

describe("plans", () => {
  it("builds lookup keys", () => {
    expect(lookupKey("agency_extra_site", "year")).toBe("hui_agency_extra_site_annual");
    expect(lookupKey("pro", "month")).toBe("hui_pro_monthly");
  });
  it("parses lookup keys", () => {
    expect(planFromLookupKey("hui_pro_monthly")).toEqual({ plan: "pro", interval: "month" });
    expect(planFromLookupKey("hui_agency_extra_site_annual")).toEqual({ plan: "agency_extra_site", interval: "year" });
    expect(planFromLookupKey("nope")).toBeNull();
  });
  it("site limits", () => {
    expect(siteLimit("starter")).toBe(1);
    expect(siteLimit("pro")).toBe(5);
    expect(siteLimit("agency")).toBeNull();
  });
  it("extra sites only for agency beyond 10", () => {
    expect(extraSitesFor("agency", 9)).toBe(0);
    expect(extraSitesFor("agency", 25)).toBe(15);
    expect(extraSitesFor("pro", 7)).toBe(0);
  });
  it("exact prices", () => {
    expect(PLANS.agency.annualCents).toBe(279000);
    expect(PLANS.starter.monthlyCents).toBe(4900);
    expect(EXTRA_SITE_CENTS).toEqual({ month: 1900, year: 19000 });
    expect(BETA_MAX_SITES).toBe(10);
  });
});

describe("planFromPrice", () => {
  it("maps through the expanded product's hui_product and the price's interval, even without a lookup key", () => {
    expect(planFromPrice({ lookup_key: null, recurring: { interval: "year" }, product: { metadata: { hui_product: "pro" } } })).toEqual({ plan: "pro", interval: "year" });
    expect(planFromPrice({ lookup_key: null, recurring: { interval: "month" }, product: { metadata: { hui_product: "agency_extra_site" } } })).toEqual({ plan: "agency_extra_site", interval: "month" });
  });
  it("falls back to the lookup key (product not expanded, or not a HUI product)", () => {
    expect(planFromPrice({ lookup_key: "hui_agency_annual", product: "prod_1" })).toEqual({ plan: "agency", interval: "year" });
    expect(planFromPrice({ lookup_key: "hui_starter_monthly", recurring: { interval: "month" }, product: { metadata: {} } })).toEqual({ plan: "starter", interval: "month" });
  });
  it("unknown prices stay unknown", () => {
    expect(planFromPrice({ lookup_key: null, recurring: { interval: "month" }, product: { metadata: { hui_product: "other" } } })).toBeNull();
    expect(planFromPrice({ lookup_key: null, recurring: { interval: "week" }, product: { metadata: { hui_product: "pro" } } })).toBeNull();
    expect(planFromPrice({ lookup_key: null, product: { deleted: true } })).toBeNull();
  });
});

describe("Shopify charges", () => {
  const IDS: PlanId[] = ["starter", "pro", "agency"];
  const INTERVALS: Interval[] = ["month", "year"];

  it("tier rank", () => {
    expect(PLAN_RANK).toEqual({ starter: 1, pro: 2, agency: 3 });
  });

  it("the charge for each tier and interval comes from PLANS", () => {
    expect(shopifyChargeFor("starter", "month")).toEqual({ name: "HUI Starter", amount: "49.00", currencyCode: "USD", interval: "EVERY_30_DAYS" });
    expect(shopifyChargeFor("starter", "year")).toEqual({ name: "HUI Starter (annual)", amount: "490.00", currencyCode: "USD", interval: "ANNUAL" });
    expect(shopifyChargeFor("pro", "month")).toEqual({ name: "HUI Pro", amount: "129.00", currencyCode: "USD", interval: "EVERY_30_DAYS" });
    expect(shopifyChargeFor("pro", "year")).toEqual({ name: "HUI Pro (annual)", amount: "1290.00", currencyCode: "USD", interval: "ANNUAL" });
    expect(shopifyChargeFor("agency", "month")).toEqual({ name: "HUI Agency", amount: "279.00", currencyCode: "USD", interval: "EVERY_30_DAYS" });
    expect(shopifyChargeFor("agency", "year")).toEqual({ name: "HUI Agency (annual)", amount: "2790.00", currencyCode: "USD", interval: "ANNUAL" });
    for (const id of IDS) {
      expect(Math.round(Number(shopifyChargeFor(id, "month").amount) * 100)).toBe(PLANS[id].monthlyCents);
      expect(Math.round(Number(shopifyChargeFor(id, "year").amount) * 100)).toBe(PLANS[id].annualCents);
    }
  });

  it("a charge maps back to its tier and interval", () => {
    for (const id of IDS) {
      for (const interval of INTERVALS) {
        expect(planFromShopifyCharge(shopifyChargeFor(id, interval))).toEqual({ plan: id, interval, known: true });
      }
    }
  });

  it("an old price still maps by name", () => {
    expect(planFromShopifyCharge({ name: "HUI Pro", amount: "99.00", currencyCode: "USD", interval: "EVERY_30_DAYS" })).toEqual({ plan: "pro", interval: "month", known: true });
    expect(planFromShopifyCharge({ name: "  hui agency (ANNUAL) ", amount: null, currencyCode: "USD", interval: "ANNUAL" })).toEqual({ plan: "agency", interval: "year", known: true });
    expect(planFromShopifyCharge({ name: "HUI Pro", amount: "99.00", currencyCode: "USD", interval: null })).toEqual({ plan: "pro", interval: null, known: true });
  });

  it("an unknown name maps by price", () => {
    expect(planFromShopifyCharge({ name: "Legacy", amount: "279.00", currencyCode: "USD", interval: "EVERY_30_DAYS" })).toEqual({ plan: "agency", interval: "month", known: true });
    expect(planFromShopifyCharge({ name: null, amount: "1290.00", currencyCode: "USD", interval: "ANNUAL" })).toEqual({ plan: "pro", interval: "year", known: true });
    // A monthly price at the annual interval is not a PLANS price.
    expect(planFromShopifyCharge({ name: "Legacy", amount: "279.00", currencyCode: "USD", interval: "ANNUAL" })).toEqual({ plan: "starter", interval: "year", known: false });
  });

  it("an unknown charge is Starter and not known", () => {
    expect(planFromShopifyCharge({ name: "Enterprise", amount: "999.00", currencyCode: "USD", interval: "EVERY_30_DAYS" })).toEqual({ plan: "starter", interval: "month", known: false });
    expect(planFromShopifyCharge({ name: null, amount: null, currencyCode: "USD", interval: null })).toEqual({ plan: "starter", interval: null, known: false });
    expect(planFromShopifyCharge({ name: "HUI Pro", amount: "129.00", currencyCode: "USD", interval: "EVERY_90_DAYS" })).toEqual({ plan: "pro", interval: null, known: true });
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(planFromShopifyCharge({ name, amount: null, currencyCode: "USD", interval: null })).toEqual({ plan: "starter", interval: null, known: false });
      expect(planFromShopifyCharge({ name, amount: name, currencyCode: name, interval: name })).toEqual({ plan: "starter", interval: null, known: false });
    }
    for (const amount of ["", "abc", "-129.00", "129.001", "1e2", "Infinity", "NaN", " "]) {
      expect(planFromShopifyCharge({ name: null, amount, currencyCode: "USD", interval: "EVERY_30_DAYS" })).toEqual({ plan: "starter", interval: "month", known: false });
    }
  });

  it("a price match needs USD", () => {
    expect(planFromShopifyCharge({ name: null, amount: "129.00", currencyCode: "EUR", interval: "EVERY_30_DAYS" })).toEqual({ plan: "starter", interval: "month", known: false });
    expect(planFromShopifyCharge({ name: null, amount: "129.00", currencyCode: null, interval: "EVERY_30_DAYS" })).toEqual({ plan: "starter", interval: "month", known: false });
    // The name still maps whatever the currency.
    expect(planFromShopifyCharge({ name: "HUI Pro", amount: "129.00", currencyCode: "EUR", interval: "EVERY_30_DAYS" })).toEqual({ plan: "pro", interval: "month", known: true });
  });

  it("tierOrStarter reads a known tier and nothing else", () => {
    expect(tierOrStarter("pro")).toBe("pro");
    expect(tierOrStarter("agency")).toBe("agency");
    for (const v of [null, "", "Pro", "enterprise", "constructor", "__proto__", "toString"]) expect(tierOrStarter(v)).toBe("starter");
  });

  it('amount "129.0" and "129" equal "129.00"', () => {
    for (const amount of ["129.0", "129", "129.00", " 129.00 "]) {
      expect(planFromShopifyCharge({ name: null, amount, currencyCode: "USD", interval: "EVERY_30_DAYS" })).toEqual({ plan: "pro", interval: "month", known: true });
    }
    expect(planFromShopifyCharge({ name: null, amount: "2790.0", currencyCode: "USD", interval: "ANNUAL" })).toEqual({ plan: "agency", interval: "year", known: true });
  });

  it("a lower tier at any interval and the same tier from annual to monthly are downgrades; a higher tier, monthly to annual and the same plan are not", () => {
    for (const fromPlan of IDS) {
      for (const fromInterval of [...INTERVALS, null] as (Interval | null)[]) {
        for (const toPlan of IDS) {
          for (const toInterval of INTERVALS) {
            const expected = PLAN_RANK[toPlan] < PLAN_RANK[fromPlan] || (toPlan === fromPlan && fromInterval === "year" && toInterval === "month");
            expect(isShopifyDowngrade({ plan: fromPlan, interval: fromInterval }, { plan: toPlan, interval: toInterval }), `${fromPlan}/${fromInterval} -> ${toPlan}/${toInterval}`).toBe(expected);
          }
        }
      }
    }
    expect(isShopifyDowngrade({ plan: "agency", interval: "month" }, { plan: "pro", interval: "year" })).toBe(true);
    expect(isShopifyDowngrade({ plan: "pro", interval: "year" }, { plan: "pro", interval: "month" })).toBe(true);
    expect(isShopifyDowngrade({ plan: "pro", interval: "month" }, { plan: "pro", interval: "year" })).toBe(false);
    expect(isShopifyDowngrade({ plan: "pro", interval: "year" }, { plan: "agency", interval: "month" })).toBe(false);
    expect(isShopifyDowngrade({ plan: "pro", interval: null }, { plan: "pro", interval: "month" })).toBe(false);
  });

  it("Agency through Shopify is limited to the included sites", () => {
    expect(shopifySiteLimit("agency")).toBe(10);
    expect(siteLimit("agency")).toBeNull();
  });
  it("the listing rows match PLANS", () => {
    const rows = shopifyListingPlans();
    for (const row of rows) {
      const id = row.handle as PlanId;
      expect(IDS).toContain(id);
      expect(row.monthlyUsd * 100).toBe(PLANS[id].monthlyCents);
      expect(row.yearlyUsd * 100).toBe(PLANS[id].annualCents);
      expect(row.yearlyUsd).toBe(row.monthlyUsd * 10);
      expect(row.sites).toBe(PLANS[id].includedSites);
    }
    expect(rows).toEqual([
      { name: "Starter", handle: "starter", monthlyUsd: 49, yearlyUsd: 490, sites: 1, articlesPerSite: 8 },
      { name: "Pro", handle: "pro", monthlyUsd: 129, yearlyUsd: 1290, sites: 5, articlesPerSite: 20 },
      { name: "Agency", handle: "agency", monthlyUsd: 279, yearlyUsd: 2790, sites: 10, articlesPerSite: 30 },
    ]);
  });
});
