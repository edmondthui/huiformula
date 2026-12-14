import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ctor = vi.hoisted(() => vi.fn());
vi.mock("stripe", () => ({
  default: class {
    constructor(...args: unknown[]) {
      ctor(...args);
    }
  },
}));

beforeEach(() => {
  vi.resetModules();
  ctor.mockClear();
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
