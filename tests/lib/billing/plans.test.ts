import { describe, expect, it } from "vitest";
import {
  BETA_MAX_SITES,
  EXTRA_SITE_CENTS,
  PLANS,
  extraSitesFor,
  lookupKey,
  planFromLookupKey,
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
