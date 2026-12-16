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
  isKnownShopifyHandle,
  planFromShopifyHandle,
  shopifyListingPlans,
  shopifySiteLimit,
  siteLimit,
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

describe("Shopify plan handles", () => {
  it("maps the three public handles and the internal plan", () => {
    expect(planFromShopifyHandle("starter")).toBe("starter");
    expect(planFromShopifyHandle("pro")).toBe("pro");
    expect(planFromShopifyHandle("agency")).toBe("agency");
    expect(planFromShopifyHandle("internal")).toBe("agency");
    expect(PLAN_RANK).toEqual({ starter: 1, pro: 2, agency: 3 });
  });
  it("accepts an interval suffix and any case", () => {
    expect(planFromShopifyHandle("Pro-Annual")).toBe("pro");
    expect(planFromShopifyHandle(" pro-monthly ")).toBe("pro");
    expect(planFromShopifyHandle("agency-yearly")).toBe("agency");
    expect(isKnownShopifyHandle("Pro-Annual")).toBe(true);
  });
  it("an unknown handle is Starter", () => {
    for (const h of ["enterprise", "", null, undefined, "pro-max"]) {
      expect(planFromShopifyHandle(h)).toBe("starter");
      expect(isKnownShopifyHandle(h)).toBe(false);
    }
  });
  it("Agency through Shopify is limited to the included sites", () => {
    expect(shopifySiteLimit("agency")).toBe(10);
    expect(siteLimit("agency")).toBeNull();
  });
  it("the listing rows match PLANS", () => {
    const rows = shopifyListingPlans();
    for (const row of rows) {
      const id = planFromShopifyHandle(row.handle);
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
