import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { billingCustomers, sites, subscriptions } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string; email: string; emailVerified: boolean } | null, configured: true }));
const stripe = vi.hoisted(() => ({
  customers: { create: vi.fn() },
  subscriptions: { list: vi.fn() },
  coupons: { retrieve: vi.fn() },
  checkout: { sessions: { create: vi.fn(), list: vi.fn(), expire: vi.fn(), retrieve: vi.fn() } },
  billingPortal: { sessions: { create: vi.fn() } },
}));
const prices = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); } }));
vi.mock("@/lib/billing/stripe", () => ({
  getStripe: () => stripe,
  getPriceIdsByLookupKey: (keys: string[]) => prices(keys),
  isBillingConfigured: () => state.configured,
}));

import { openBillingPortal, startCheckout } from "@/app/billing/actions";

let db: Db;
const form = (plan: string, interval: string) => { const f = new FormData(); f.set("plan", plan); f.set("interval", interval); return f; };

beforeEach(async () => {
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "me@example.com", emailVerified: true };
  state.configured = true;
  vi.stubEnv("BETTER_AUTH_URL", "https://huiformula.com/");
  stripe.customers.create.mockReset().mockResolvedValue({ id: "cus_new" });
  stripe.coupons.retrieve.mockReset().mockResolvedValue({ id: "founding-agency", valid: true });
  stripe.checkout.sessions.create.mockReset().mockResolvedValue({ url: "https://checkout.stripe.com/c/pay/cs_1" });
  stripe.subscriptions.list.mockReset().mockResolvedValue({ data: [] });
  stripe.checkout.sessions.list.mockReset().mockResolvedValue({ data: [] });
  stripe.checkout.sessions.expire.mockReset().mockResolvedValue({});
  stripe.billingPortal.sessions.create.mockReset().mockResolvedValue({ url: "https://billing.stripe.com/p/session/1" });
  prices.mockReset().mockImplementation(async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, `price_${k}`])));
});

describe("startCheckout", () => {
  it("billing not configured goes back to /pricing without calling Stripe", async () => {
    state.configured = false;
    await expect(startCheckout(form("pro", "month"))).rejects.toThrow(/^REDIRECT:\/pricing$/);
    expect(stripe.customers.create).not.toHaveBeenCalled();
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("signed out goes to sign-in with next=/pricing", async () => {
    state.user = null;
    await expect(startCheckout(form("pro", "month"))).rejects.toThrow("REDIRECT:/sign-in?next=/pricing");
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("unverified email goes to /pricing?billing=verify", async () => {
    state.user = { id: "acct", email: "me@example.com", emailVerified: false };
    await expect(startCheckout(form("pro", "month"))).rejects.toThrow("REDIRECT:/pricing?billing=verify");
    expect(stripe.customers.create).not.toHaveBeenCalled();
  });

  it("an unknown plan or interval goes back to /pricing without calling Stripe", async () => {
    await expect(startCheckout(form("enterprise", "month"))).rejects.toThrow("REDIRECT:/pricing");
    await expect(startCheckout(form("pro", "weekly"))).rejects.toThrow("REDIRECT:/pricing");
    expect(stripe.customers.create).not.toHaveBeenCalled();
  });

  it("creates a Checkout session for the customer and redirects to it", async () => {
    await expect(startCheckout(form("pro", "month"))).rejects.toThrow("REDIRECT:https://checkout.stripe.com/c/pay/cs_1");
    const params = stripe.checkout.sessions.create.mock.calls[0]![0];
    expect(params).toMatchObject({
      mode: "subscription",
      customer: "cus_new",
      client_reference_id: "acct",
      line_items: [{ price: "price_hui_pro_monthly", quantity: 1 }],
      success_url: "https://huiformula.com/billing/success?session_id={CHECKOUT_SESSION_ID}",
      cancel_url: "https://huiformula.com/pricing",
      allow_promotion_codes: true,
    });
    expect(params.integration_identifier).toMatch(/^hui-checkout-[a-z]{8}$/);
    expect(stripe.coupons.retrieve).not.toHaveBeenCalled();
    expect(await db.select().from(billingCustomers)).toHaveLength(1);
  });

  it("agency annual counts active unpaused sites and applies the founding coupon while valid", async () => {
    await db.insert(sites).values([
      ...Array.from({ length: 12 }, (_, i) => ({ accountId: "acct", url: `https://s${i}.com`, domain: `s${i}.com` })),
      { accountId: "acct", url: "https://p.com", domain: "p.com", pausedAt: new Date() },
    ]);
    await expect(startCheckout(form("agency", "year"))).rejects.toThrow("REDIRECT:https://checkout.stripe.com");
    expect(stripe.coupons.retrieve).toHaveBeenCalledWith("founding-agency");
    const params = stripe.checkout.sessions.create.mock.calls[0]![0];
    expect(params.line_items).toEqual([
      { price: "price_hui_agency_annual", quantity: 1 },
      { price: "price_hui_agency_extra_site_annual", quantity: 2 },
    ]);
    expect(params.discounts).toEqual([{ coupon: "founding-agency" }]);
  });

  it("a missing founding coupon means no discount", async () => {
    stripe.coupons.retrieve.mockRejectedValue(Object.assign(new Error("No such coupon"), { code: "resource_missing" }));
    await expect(startCheckout(form("agency", "year"))).rejects.toThrow("REDIRECT:https://checkout.stripe.com");
    const params = stripe.checkout.sessions.create.mock.calls[0]![0];
    expect(params).not.toHaveProperty("discounts");
    expect(params.allow_promotion_codes).toBe(true);
  });

  it("founding coupon used up between the check and session create: retries once without it, offering promotion codes", async () => {
    const couponGone = Object.assign(new Error("This coupon has expired."), { type: "StripeInvalidRequestError", code: "coupon_expired", param: "discounts[0][coupon]" });
    stripe.checkout.sessions.create.mockRejectedValueOnce(couponGone);
    await expect(startCheckout(form("agency", "year"))).rejects.toThrow("REDIRECT:https://checkout.stripe.com/c/pay/cs_1");
    expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(2);
    const [first, second] = stripe.checkout.sessions.create.mock.calls.map((c) => c[0]);
    expect(first.discounts).toEqual([{ coupon: "founding-agency" }]);
    expect(second).not.toHaveProperty("discounts");
    expect(second.allow_promotion_codes).toBe(true);
    expect(second.line_items).toEqual(first.line_items);
  });

  it("a coupon error on the retry, or any other Stripe error, is not retried", async () => {
    const other = Object.assign(new Error("No such price"), { type: "StripeInvalidRequestError", code: "resource_missing", param: "line_items[0][price]" });
    stripe.checkout.sessions.create.mockRejectedValueOnce(other);
    await expect(startCheckout(form("agency", "year"))).rejects.toThrow("No such price");
    expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(1);

    stripe.checkout.sessions.create.mockClear();
    const couponGone = Object.assign(new Error("This coupon has expired."), { type: "StripeInvalidRequestError", code: "coupon_expired", param: "discounts[0][coupon]" });
    stripe.checkout.sessions.create.mockRejectedValueOnce(couponGone).mockRejectedValueOnce(couponGone);
    await expect(startCheckout(form("agency", "year"))).rejects.toThrow("This coupon has expired.");
    expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(2);
  });

  it("an account with an access-status subscription opens the Portal, never a second Checkout", async () => {
    await db.insert(billingCustomers).values({ accountId: "acct", stripeCustomerId: "cus_old" });
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "past_due", plan: "pro", interval: "month" });
    await expect(startCheckout(form("agency", "year"))).rejects.toThrow("REDIRECT:https://billing.stripe.com/p/session/1");
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith({ customer: "cus_old", return_url: "https://huiformula.com/dashboard/billing" });
  });

  it("a canceled subscription does not block a new Checkout, and the existing customer is reused", async () => {
    await db.insert(billingCustomers).values({ accountId: "acct", stripeCustomerId: "cus_old" });
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "canceled", plan: "pro", interval: "month" });
    await expect(startCheckout(form("starter", "year"))).rejects.toThrow("REDIRECT:https://checkout.stripe.com");
    expect(stripe.customers.create).not.toHaveBeenCalled();
    expect(stripe.checkout.sessions.create.mock.calls[0]![0].customer).toBe("cus_old");
  });
});

describe("startCheckout double submit", () => {
  it("expires the customer's earlier open session before creating the new one", async () => {
    await expect(startCheckout(form("pro", "month"))).rejects.toThrow("REDIRECT:https://checkout.stripe.com");
    stripe.checkout.sessions.list.mockResolvedValue({ data: [{ id: "cs_first", status: "open" }] });
    await expect(startCheckout(form("pro", "month"))).rejects.toThrow("REDIRECT:https://checkout.stripe.com");
    expect(stripe.checkout.sessions.list).toHaveBeenLastCalledWith({ customer: "cus_new", status: "open", limit: 10 });
    expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith("cs_first");
    const expireOrder = stripe.checkout.sessions.expire.mock.invocationCallOrder[0]!;
    const secondCreateOrder = stripe.checkout.sessions.create.mock.invocationCallOrder[1]!;
    expect(expireOrder).toBeLessThan(secondCreateOrder);
  });
});

describe("startCheckout when Stripe is ahead of the mirror", () => {
  it("a live subscription in Stripe that the mirror lacks sends the owner to /billing/success, not a second Checkout", async () => {
    stripe.subscriptions.list.mockResolvedValue({ data: [{ id: "sub_1", status: "active" }] });
    await expect(startCheckout(form("pro", "month"))).rejects.toThrow("REDIRECT:/billing/success");
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });
});

describe("openBillingPortal", () => {
  it("signed out goes to sign-in with next=/dashboard/billing", async () => {
    state.user = null;
    await expect(openBillingPortal()).rejects.toThrow("REDIRECT:/sign-in?next=/dashboard/billing");
  });

  it("no Stripe customer yet goes to /pricing", async () => {
    await expect(openBillingPortal()).rejects.toThrow("REDIRECT:/pricing");
    expect(stripe.billingPortal.sessions.create).not.toHaveBeenCalled();
  });

  it("opens the Portal for the account's customer, returning to /dashboard/billing", async () => {
    await db.insert(billingCustomers).values({ accountId: "acct", stripeCustomerId: "cus_old" });
    await expect(openBillingPortal()).rejects.toThrow("REDIRECT:https://billing.stripe.com/p/session/1");
    expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith({ customer: "cus_old", return_url: "https://huiformula.com/dashboard/billing" });
  });
});
