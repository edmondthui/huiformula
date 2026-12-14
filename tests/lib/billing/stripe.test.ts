import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ctor = vi.hoisted(() => vi.fn());
const listPrices = vi.hoisted(() => vi.fn());
vi.mock("stripe", () => ({
  default: class {
    prices = { list: listPrices };
    constructor(...args: unknown[]) {
      ctor(...args);
    }
  },
}));

beforeEach(() => {
  vi.resetModules();
  ctor.mockClear();
  listPrices.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe("isBillingConfigured", () => {
  it("is false without STRIPE_SECRET_KEY and true with it, read at call time", async () => {
    const { isBillingConfigured } = await import("@/lib/billing/stripe");
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    expect(isBillingConfigured()).toBe(false);
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_123");
    expect(isBillingConfigured()).toBe(true);
  });
});

describe("getStripe", () => {
  it("uses a short timeout and two network retries (calls run inside DB transactions)", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_123");
    const { getStripe } = await import("@/lib/billing/stripe");
    getStripe();
    expect(ctor).toHaveBeenCalledWith("sk_test_123", expect.objectContaining({ timeout: 15_000, maxNetworkRetries: 2 }));
  });
});

describe("getPriceIdsByLookupKey", () => {
  const priceFor = (key: string) => ({ id: `price_${key}`, lookup_key: key });

  it("returns the price id for every key, asking Stripe once for active prices", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_123");
    listPrices.mockResolvedValue({ data: ["hui_pro_monthly", "hui_pro_annual"].map(priceFor) });
    const { getPriceIdsByLookupKey } = await import("@/lib/billing/stripe");
    expect(await getPriceIdsByLookupKey(["hui_pro_monthly", "hui_pro_annual"])).toEqual({
      hui_pro_monthly: "price_hui_pro_monthly",
      hui_pro_annual: "price_hui_pro_annual",
    });
    expect(listPrices).toHaveBeenCalledWith({ lookup_keys: ["hui_pro_monthly", "hui_pro_annual"], active: true, limit: 100 });
  });

  it("throws an error naming the key Stripe does not have", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_123");
    listPrices.mockResolvedValue({ data: [priceFor("hui_pro_monthly")] });
    const { getPriceIdsByLookupKey } = await import("@/lib/billing/stripe");
    await expect(getPriceIdsByLookupKey(["hui_pro_monthly", "hui_pro_annual"])).rejects.toThrow(/hui_pro_annual/);
  });

  it("serves repeat calls from the cache", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_123");
    listPrices.mockResolvedValue({ data: [priceFor("hui_pro_monthly")] });
    const { getPriceIdsByLookupKey } = await import("@/lib/billing/stripe");
    await getPriceIdsByLookupKey(["hui_pro_monthly"]);
    await getPriceIdsByLookupKey(["hui_pro_monthly"]);
    expect(listPrices).toHaveBeenCalledTimes(1);
  });
});
