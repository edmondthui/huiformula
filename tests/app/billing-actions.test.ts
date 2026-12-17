import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import { encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { billingCustomers, connections, shopifyInstallations, sites, subscriptions } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";
import { fakeShopify, type FakeShopify } from "../helpers/fake-shopify";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; email: string; emailVerified: boolean } | null,
  configured: true,
  fetch: null as unknown,
}));
const stripe = vi.hoisted(() => ({
  customers: { create: vi.fn(), list: vi.fn() },
  subscriptions: { list: vi.fn(), retrieve: vi.fn(), update: vi.fn() },
  coupons: { retrieve: vi.fn() },
  checkout: { sessions: { create: vi.fn(), list: vi.fn(), expire: vi.fn(), retrieve: vi.fn() } },
  billingPortal: { sessions: { create: vi.fn() } },
}));
const prices = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); } }));
vi.mock("@/lib/crawl/safe-fetch", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/crawl/safe-fetch")>();
  return { ...orig, safeFetch: ((url, init) => (state.fetch as FetchLike)(url, init)) as FetchLike };
});
vi.mock("@/lib/billing/stripe", () => ({
  getStripe: () => stripe,
  getPriceIdsByLookupKey: (keys: string[]) => prices(keys),
  isBillingConfigured: () => state.configured,
}));

import { changePlan, choosePlan, openBillingPortal, startCheckout } from "@/app/billing/actions";

const LOCKED = { timeout: 5_000, maxNetworkRetries: 0 };
const EXPAND = { expand: ["items.data.price.product", "discounts"] };
/** The charged update's own options: longer timeout, retries, and an idempotency key. */
const PAID = { timeout: 15_000, maxNetworkRetries: 2, idempotencyKey: expect.stringMatching(/^plan-change:sub_1:[0-9a-f]{32}:\d+$/) };
let db: Db;
const form = (plan: string, interval: string) => { const f = new FormData(); f.set("plan", plan); f.set("interval", interval); return f; };

beforeEach(async () => {
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "me@example.com", emailVerified: true };
  state.configured = true;
  vi.stubEnv("BETTER_AUTH_URL", "https://huiformula.com/");
  stripe.customers.create.mockReset().mockResolvedValue({ id: "cus_new" });
  stripe.customers.list.mockReset().mockResolvedValue({ data: [] });
  stripe.subscriptions.retrieve.mockReset();
  stripe.subscriptions.update.mockReset().mockResolvedValue({});
  stripe.coupons.retrieve.mockReset().mockResolvedValue({ id: "founding-agency", valid: true });
  stripe.checkout.sessions.create.mockReset().mockResolvedValue({ url: "https://checkout.stripe.com/c/pay/cs_1" });
  stripe.checkout.sessions.retrieve.mockReset();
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
    expect(stripe.checkout.sessions.list).toHaveBeenLastCalledWith({ customer: "cus_new", status: "open", limit: 10 }, LOCKED);
    expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith("cs_first", {}, LOCKED);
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

  it("no Stripe customer goes to the billing page, never /pricing", async () => {
    await expect(openBillingPortal()).rejects.toThrow(/^REDIRECT:\/dashboard\/billing$/);
    expect(stripe.billingPortal.sessions.create).not.toHaveBeenCalled();
  });

  it("opens the Portal for the account's customer, returning to /dashboard/billing", async () => {
    await db.insert(billingCustomers).values({ accountId: "acct", stripeCustomerId: "cus_old" });
    await expect(openBillingPortal()).rejects.toThrow("REDIRECT:https://billing.stripe.com/p/session/1");
    expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith({ customer: "cus_old", return_url: "https://huiformula.com/dashboard/billing" });
  });
});

describe("changePlan", () => {
  type LiveItem = { id: string; key: string; quantity?: number };
  const live = (status: string, items: LiveItem[], customer = "cus_old") => ({
    id: "sub_1",
    customer,
    status,
    items: { data: items.map((i) => ({ id: i.id, quantity: i.quantity ?? 1, price: { id: `price_${i.key}`, lookup_key: i.key } })) },
  });
  const subscribe = async (plan: "starter" | "pro" | "agency", interval: "month" | "year", status = "active", extraSites = 0) => {
    await db.insert(billingCustomers).values({ accountId: "acct", stripeCustomerId: "cus_old" });
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status, plan, interval, extraSites });
  };
  const updateCall = () => {
    expect(stripe.subscriptions.update).toHaveBeenCalledTimes(1);
    const [id, params] = stripe.subscriptions.update.mock.calls[0]!;
    expect(id).toBe("sub_1");
    expect(params.proration_behavior).toBe("always_invoice");
    expect(params).not.toHaveProperty("discounts");
    return params.items;
  };

  it("starter -> pro monthly: one update swapping the plan item's price, invoiced now", async () => {
    await subscribe("starter", "month");
    stripe.subscriptions.retrieve.mockResolvedValue(live("active", [{ id: "si_base", key: "hui_starter_monthly" }]));
    await expect(changePlan(form("pro", "month"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=changed");
    expect(stripe.subscriptions.retrieve).toHaveBeenCalledWith("sub_1", EXPAND, LOCKED);
    expect(updateCall()).toEqual([{ id: "si_base", price: "price_hui_pro_monthly" }]);
    expect(stripe.subscriptions.update.mock.calls[0]![1].payment_behavior).toBe("pending_if_incomplete");
    expect(stripe.subscriptions.update.mock.calls[0]![2]).toEqual(PAID);
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("pro -> agency annual: swaps the plan item; the extra-site quantity is left to the webhook's sync", async () => {
    await subscribe("pro", "month");
    stripe.subscriptions.retrieve.mockResolvedValue(live("active", [{ id: "si_base", key: "hui_pro_monthly" }]));
    await expect(changePlan(form("agency", "year"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=changed");
    expect(updateCall()).toEqual([{ id: "si_base", price: "price_hui_agency_annual" }]);
  });

  it("agency -> pro (a downgrade): one update that deletes every extra-site item, default payment behavior", async () => {
    await subscribe("agency", "month", "active", 5);
    stripe.subscriptions.retrieve.mockResolvedValue(
      live("active", [
        { id: "si_base", key: "hui_agency_monthly" },
        { id: "si_extra", key: "hui_agency_extra_site_monthly", quantity: 3 },
        { id: "si_extra2", key: "hui_agency_extra_site_monthly", quantity: 2 },
      ]),
    );
    await expect(changePlan(form("pro", "month"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=changed");
    expect(updateCall()).toEqual([
      { id: "si_base", price: "price_hui_pro_monthly" },
      { id: "si_extra", deleted: true },
      { id: "si_extra2", deleted: true },
    ]);
    expect(stripe.subscriptions.update.mock.calls[0]![1]).not.toHaveProperty("payment_behavior");
  });

  /**
   * A subscription whose items must share one interval (Stripe's classic billing mode): every
   * update is checked against the resulting items, like Stripe does, and pending updates refuse
   * deletions. Records each update's resulting intervals.
   */
  const intervalCheckedStripe = (items: LiveItem[], opts: { declinePaid?: boolean } = {}) => {
    const state = items.map((i) => ({ ...i, quantity: i.quantity ?? 1 }));
    const intervalOf = (key: string) => (key.endsWith("_annual") ? "year" : "month");
    stripe.subscriptions.retrieve.mockImplementation(async () => live("active", state));
    stripe.subscriptions.update.mockImplementation(async (_id: string, params: { items: { id: string; price?: string; deleted?: boolean }[]; payment_behavior?: string }) => {
      const pending = params.payment_behavior === "pending_if_incomplete";
      if (pending && params.items.some((i) => i.deleted)) throw Object.assign(new Error("Pending updates can't delete items"), { type: "StripeInvalidRequestError" });
      const next = state
        .filter((s) => !params.items.some((i) => i.id === s.id && i.deleted))
        .map((s) => {
          const change = params.items.find((i) => i.id === s.id && i.price);
          return change ? { ...s, key: change.price!.replace(/^price_/, "") } : s;
        });
      if (new Set(next.map((s) => intervalOf(s.key))).size > 1) {
        throw Object.assign(new Error("All prices on a subscription must have the same recurring interval"), { type: "StripeInvalidRequestError" });
      }
      if (pending && opts.declinePaid) return { id: "sub_1", pending_update: { expires_at: 1, subscription_items: [] } };
      state.splice(0, state.length, ...next);
      return { id: "sub_1", pending_update: null };
    });
    return state;
  };

  it("agency monthly with extra sites -> pro annual: deletes the extra-site items first (a credit), then the paid swap; never two intervals", async () => {
    await subscribe("agency", "month", "active", 3);
    const state = intervalCheckedStripe([
      { id: "si_base", key: "hui_agency_monthly" },
      { id: "si_extra", key: "hui_agency_extra_site_monthly", quantity: 3 },
    ]);
    await expect(changePlan(form("pro", "year"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=changed");
    expect(stripe.subscriptions.update).toHaveBeenCalledTimes(2);
    const [[, cleanup, cleanupOpts], [, paid, paidOpts]] = stripe.subscriptions.update.mock.calls as [string, Record<string, unknown>, unknown][];
    expect(cleanup).toEqual({ items: [{ id: "si_extra", deleted: true }], proration_behavior: "always_invoice" });
    expect(cleanupOpts).toEqual(LOCKED);
    expect(paid).toEqual({ items: [{ id: "si_base", price: "price_hui_pro_annual" }], proration_behavior: "always_invoice", payment_behavior: "pending_if_incomplete" });
    expect(paidOpts).toEqual(PAID);
    expect(state).toEqual([{ id: "si_base", key: "hui_pro_annual", quantity: 1 }]);
  });

  it("agency monthly -> pro annual, card declined: the old Agency plan stays, without the extra-site items (the sync re-adds them)", async () => {
    await subscribe("agency", "month", "active", 3);
    const state = intervalCheckedStripe(
      [
        { id: "si_base", key: "hui_agency_monthly" },
        { id: "si_extra", key: "hui_agency_extra_site_monthly", quantity: 3 },
      ],
      { declinePaid: true },
    );
    await expect(changePlan(form("pro", "year"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=payment_failed");
    expect(stripe.subscriptions.update).toHaveBeenCalledTimes(2);
    expect(state).toEqual([{ id: "si_base", key: "hui_agency_monthly", quantity: 1 }]);
  });

  it("agency monthly -> agency annual (paid): both items move to annual in the one pending update", async () => {
    await subscribe("agency", "month", "active", 3);
    const state = intervalCheckedStripe([
      { id: "si_base", key: "hui_agency_monthly" },
      { id: "si_extra", key: "hui_agency_extra_site_monthly", quantity: 3 },
    ]);
    await expect(changePlan(form("agency", "year"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=changed");
    expect(stripe.subscriptions.update).toHaveBeenCalledTimes(1);
    expect(state.map((s) => s.key)).toEqual(["hui_agency_annual", "hui_agency_extra_site_annual"]);
  });

  it("agency annual with extra sites -> pro monthly (a downgrade): one update, never two intervals", async () => {
    await subscribe("agency", "year", "active", 3);
    const state = intervalCheckedStripe([
      { id: "si_base", key: "hui_agency_annual" },
      { id: "si_extra", key: "hui_agency_extra_site_annual", quantity: 3 },
    ]);
    await expect(changePlan(form("pro", "month"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=changed");
    expect(stripe.subscriptions.update).toHaveBeenCalledTimes(1);
    expect(state.map((s) => s.key)).toEqual(["hui_pro_monthly"]);
  });

  it("an upgrade whose payment fails changes nothing (pending update) and says so", async () => {
    await subscribe("starter", "month");
    stripe.subscriptions.retrieve.mockResolvedValue(live("active", [{ id: "si_base", key: "hui_starter_monthly" }]));
    stripe.subscriptions.update.mockResolvedValue({ id: "sub_1", pending_update: { expires_at: 1, subscription_items: [] } });
    await expect(changePlan(form("pro", "month"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=payment_failed");
    expect(stripe.subscriptions.update).toHaveBeenCalledTimes(1);
  });

  it("the paid update timing out says the change is being confirmed (no error page)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await subscribe("starter", "month");
    stripe.subscriptions.retrieve.mockResolvedValue(live("active", [{ id: "si_base", key: "hui_starter_monthly" }]));
    stripe.subscriptions.update.mockRejectedValue(
      Object.assign(new Error("Request aborted due to timeout being reached (15000ms)"), { type: "StripeConnectionError" }),
    );
    await expect(changePlan(form("pro", "month"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=confirming");
    warn.mockRestore();
  });

  it("any other Stripe error on the paid update still fails loudly", async () => {
    await subscribe("starter", "month");
    stripe.subscriptions.retrieve.mockResolvedValue(live("active", [{ id: "si_base", key: "hui_starter_monthly" }]));
    stripe.subscriptions.update.mockRejectedValue(Object.assign(new Error("Invalid price"), { type: "StripeInvalidRequestError" }));
    await expect(changePlan(form("pro", "month"))).rejects.toThrow("Invalid price");
  });

  it("a double submit sends the same idempotency key; a retry a minute later gets a new one", async () => {
    await subscribe("starter", "month");
    stripe.subscriptions.retrieve.mockResolvedValue(live("active", [{ id: "si_base", key: "hui_starter_monthly" }]));
    stripe.subscriptions.update.mockResolvedValue({ id: "sub_1", pending_update: { expires_at: 1, subscription_items: [] } });
    const t0 = Date.parse("2026-12-14T10:00:05Z");
    const spy = vi.spyOn(Date, "now").mockReturnValue(t0);
    await expect(changePlan(form("pro", "month"))).rejects.toThrow("plan=payment_failed");
    spy.mockReturnValue(t0 + 3_000);
    await expect(changePlan(form("pro", "month"))).rejects.toThrow("plan=payment_failed");
    spy.mockReturnValue(t0 + 61_000);
    await expect(changePlan(form("pro", "month"))).rejects.toThrow("plan=payment_failed");
    spy.mockRestore();
    const keys = stripe.subscriptions.update.mock.calls.map((c) => (c[2] as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
    // A different target is a different key even in the same minute.
    stripe.subscriptions.update.mockClear();
    vi.spyOn(Date, "now").mockReturnValue(t0);
    await expect(changePlan(form("agency", "month"))).rejects.toThrow("plan=payment_failed");
    vi.restoreAllMocks();
    expect((stripe.subscriptions.update.mock.calls[0]![2] as { idempotencyKey: string }).idempotencyKey).not.toBe(keys[0]);
  });

  describe("the Founding Agency discount is annual only", () => {
    const founding = { id: "di_founding", object: "discount", source: { type: "coupon", coupon: "founding-agency" } };
    const other = { id: "di_other", object: "discount", source: { type: "coupon", coupon: "promo-10" } };
    const withDiscounts = (items: LiveItem[], discounts: unknown[]) => ({ ...live("active", items), discounts });

    it("agency annual -> agency monthly: swaps first with the discount on (credit at the discounted price), then removes it with no proration", async () => {
      await subscribe("agency", "year", "active", 3);
      stripe.subscriptions.retrieve.mockResolvedValue(
        withDiscounts([{ id: "si_base", key: "hui_agency_annual" }, { id: "si_extra", key: "hui_agency_extra_site_annual", quantity: 3 }], [founding]),
      );
      await expect(changePlan(form("agency", "month"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=changed");
      const calls = stripe.subscriptions.update.mock.calls as [string, Record<string, unknown>, unknown][];
      expect(calls).toHaveLength(2);
      expect(calls[0]![1]).toEqual({
        items: [
          { id: "si_base", price: "price_hui_agency_monthly" },
          { id: "si_extra", price: "price_hui_agency_extra_site_monthly" },
        ],
        proration_behavior: "always_invoice",
      });
      expect(calls[1]![1]).toEqual({ discounts: "", proration_behavior: "none" });
    });

    it("annual -> monthly keeps any other discount (removal is its own update)", async () => {
      await subscribe("agency", "year");
      stripe.subscriptions.retrieve.mockResolvedValue(withDiscounts([{ id: "si_base", key: "hui_agency_annual" }], [founding, other]));
      await expect(changePlan(form("pro", "month"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=changed");
      const calls = stripe.subscriptions.update.mock.calls as [string, Record<string, unknown>, unknown][];
      expect(calls[0]![1]).not.toHaveProperty("discounts");
      expect(calls[1]![1]).toEqual({ discounts: [{ discount: "di_other" }], proration_behavior: "none" });
    });

    it("if removing the discount fails, the plan change still stands (logged)", async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      await subscribe("agency", "year");
      stripe.subscriptions.retrieve.mockResolvedValue(withDiscounts([{ id: "si_base", key: "hui_agency_annual" }], [founding]));
      stripe.subscriptions.update.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("boom"));
      await expect(changePlan(form("agency", "month"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=changed");
      expect(err.mock.calls.flat().join(" ")).toContain("removing the founding discount");
      err.mockRestore();
    });

    it("agency annual -> pro annual keeps it (no discounts param)", async () => {
      await subscribe("agency", "year");
      stripe.subscriptions.retrieve.mockResolvedValue(withDiscounts([{ id: "si_base", key: "hui_agency_annual" }], [founding]));
      await expect(changePlan(form("pro", "year"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=changed");
      expect(updateCall()).toEqual([{ id: "si_base", price: "price_hui_pro_annual" }]);
    });

    it("a paid change to monthly removes it in a follow-up update once applied; a declined one keeps it", async () => {
      await subscribe("pro", "year");
      stripe.subscriptions.retrieve.mockResolvedValue(withDiscounts([{ id: "si_base", key: "hui_pro_annual" }], [founding]));
      stripe.subscriptions.update.mockResolvedValue({ id: "sub_1", pending_update: null });
      await expect(changePlan(form("agency", "month"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=changed");
      const calls = stripe.subscriptions.update.mock.calls as [string, Record<string, unknown>, unknown][];
      expect(calls).toHaveLength(2);
      expect(calls[0]![1]).not.toHaveProperty("discounts");
      expect(calls[0]![1].payment_behavior).toBe("pending_if_incomplete");
      expect(calls[1]![1]).toEqual({ discounts: "", proration_behavior: "none" });

      stripe.subscriptions.update.mockReset().mockResolvedValue({ id: "sub_1", pending_update: { expires_at: 1 } });
      await expect(changePlan(form("agency", "month"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=payment_failed");
      expect(stripe.subscriptions.update).toHaveBeenCalledTimes(1);
    });
  });

  it("a subscription on an old price that lost its lookup key still maps through its product (legacy price)", async () => {
    await subscribe("pro", "month");
    stripe.subscriptions.retrieve.mockResolvedValue({
      id: "sub_1",
      customer: "cus_old",
      status: "active",
      items: {
        data: [
          { id: "si_base", quantity: 1, price: { id: "price_old_pro", lookup_key: null, recurring: { interval: "month" }, product: { id: "prod_pro", metadata: { hui_product: "pro" } } } },
        ],
      },
    });
    await expect(changePlan(form("agency", "month"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=changed");
    expect(updateCall()).toEqual([{ id: "si_base", price: "price_hui_agency_monthly" }]);
  });

  it("an upgrade refused with a card error also says the payment failed", async () => {
    await subscribe("starter", "month");
    stripe.subscriptions.retrieve.mockResolvedValue(live("active", [{ id: "si_base", key: "hui_starter_monthly" }]));
    stripe.subscriptions.update.mockRejectedValue(Object.assign(new Error("Your card was declined."), { type: "StripeCardError" }));
    await expect(changePlan(form("pro", "month"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=payment_failed");
  });

  it("a downgrade is never a pending update (pro annual -> starter annual)", async () => {
    await subscribe("pro", "year");
    stripe.subscriptions.retrieve.mockResolvedValue(live("active", [{ id: "si_base", key: "hui_pro_annual" }]));
    await expect(changePlan(form("starter", "year"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=changed");
    expect(stripe.subscriptions.update.mock.calls[0]![1]).not.toHaveProperty("payment_behavior");
  });

  it("agency monthly -> annual: swaps both items to annual prices", async () => {
    await subscribe("agency", "month", "active", 3);
    stripe.subscriptions.retrieve.mockResolvedValue(
      live("active", [
        { id: "si_base", key: "hui_agency_monthly" },
        { id: "si_extra", key: "hui_agency_extra_site_monthly", quantity: 3 },
      ]),
    );
    await expect(changePlan(form("agency", "year"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=changed");
    expect(updateCall()).toEqual([
      { id: "si_base", price: "price_hui_agency_annual" },
      { id: "si_extra", price: "price_hui_agency_extra_site_annual" },
    ]);
  });

  it("past_due is sent to the Portal to fix the card; nothing changes", async () => {
    await subscribe("pro", "month", "past_due");
    await expect(changePlan(form("agency", "month"))).rejects.toThrow("REDIRECT:https://billing.stripe.com/p/session/1");
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
  });

  it("past_due in Stripe (mirror not caught up yet) is sent to the Portal too", async () => {
    await subscribe("pro", "month");
    stripe.subscriptions.retrieve.mockResolvedValue(live("past_due", [{ id: "si_base", key: "hui_pro_monthly" }]));
    await expect(changePlan(form("agency", "month"))).rejects.toThrow("REDIRECT:https://billing.stripe.com/p/session/1");
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
  });

  it("unchanged plan and interval: no update, a notice", async () => {
    await subscribe("pro", "year");
    stripe.subscriptions.retrieve.mockResolvedValue(live("active", [{ id: "si_base", key: "hui_pro_annual" }]));
    await expect(changePlan(form("pro", "year"))).rejects.toThrow("REDIRECT:/dashboard/billing?plan=unchanged");
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
  });

  it("an account without a subscription (not the owner of any) can't change one", async () => {
    await db.insert(billingCustomers).values({ accountId: "other", stripeCustomerId: "cus_other" });
    await db.insert(subscriptions).values({ id: "sub_other", accountId: "other", status: "active", plan: "pro", interval: "month" });
    await expect(changePlan(form("agency", "year"))).rejects.toThrow(/^REDIRECT:\/dashboard\/billing$/);
    expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
  });

  it("a subscription whose Stripe customer isn't the account's is refused", async () => {
    await subscribe("pro", "month");
    stripe.subscriptions.retrieve.mockResolvedValue(live("active", [{ id: "si_base", key: "hui_pro_monthly" }], "cus_someone_else"));
    await expect(changePlan(form("agency", "year"))).rejects.toThrow("does not belong");
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
  });

  it("signed out goes to sign-in; unknown values change nothing", async () => {
    await subscribe("pro", "month");
    await expect(changePlan(form("enterprise", "month"))).rejects.toThrow(/^REDIRECT:\/dashboard\/billing$/);
    await expect(changePlan(form("pro", "weekly"))).rejects.toThrow(/^REDIRECT:\/dashboard\/billing$/);
    state.user = null;
    await expect(changePlan(form("agency", "year"))).rejects.toThrow("REDIRECT:/sign-in?next=/dashboard/billing");
    expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
  });
});

describe("choosing a plan routes to Stripe or to a Shopify charge", () => {
  const SHOP = "hui-dev-test.myshopify.com";
  const SHOP_B = "hui-dev-test-b.myshopify.com";
  let shop: FakeShopify;
  let shopB: FakeShopify;

  /** Every Stripe call throws: the Shopify route must never reach Stripe. */
  const forbidStripe = () => {
    const boom = () => { throw new Error("Stripe must not be called"); };
    for (const group of [stripe.customers, stripe.subscriptions, stripe.coupons, stripe.checkout.sessions, stripe.billingPortal.sessions]) {
      for (const fn of Object.values(group)) (fn as ReturnType<typeof vi.fn>).mockImplementation(boom);
    }
    prices.mockImplementation(boom);
  };
  const stripeCalls = () =>
    [stripe.customers, stripe.subscriptions, stripe.coupons, stripe.checkout.sessions, stripe.billingPortal.sessions]
      .flatMap((g) => Object.values(g))
      .reduce((n, fn) => n + (fn as ReturnType<typeof vi.fn>).mock.calls.length, prices.mock.calls.length);

  async function install(fake: FakeShopify, over: Partial<typeof shopifyInstallations.$inferInsert> = {}): Promise<void> {
    const s = fake.store.shop;
    await db.insert(shopifyInstallations).values({
      shopDomain: s,
      shopName: s === SHOP ? "Store A" : "Store B",
      appId: fake.store.clientId,
      scopes: fake.store.scope,
      status: "active",
      installedAt: new Date("2026-12-01T00:00:00Z"),
      accessEnc: encryptSecret(fake.store.accessToken, SECRET_CONTEXT.shopifyAccessToken(s)),
      refreshEnc: encryptSecret(fake.store.refreshToken, SECRET_CONTEXT.shopifyRefreshToken(s)),
      tokenExpiresAt: new Date(Date.now() + 30 * 86_400_000),
      refreshExpiresAt: new Date(Date.now() + 80 * 86_400_000),
      ...over,
    });
  }
  async function linkedSite(domain: string, shopDomain: string, createdAt: Date): Promise<void> {
    const [row] = await db.insert(sites).values({ accountId: "acct", url: `https://${domain}/`, domain }).returning();
    await db.insert(connections).values({ siteId: row.id, platform: "shopify", status: "active", shopDomain, secretEnc: "", capabilities: [], createdAt });
  }
  const choose = (fields: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    return choosePlan(f);
  };
  const created = (fake: FakeShopify) => fake.billingCalls("HuiAppSubscriptionCreate");
  const fakeCalls = () => shop.graphqlCalls().length + shopB.graphqlCalls().length;

  beforeEach(async () => {
    vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
    shop = fakeShopify();
    shopB = fakeShopify({ shop: SHOP_B });
    vi.stubEnv("SHOPIFY_CLIENT_ID", shop.store.clientId);
    vi.stubEnv("SHOPIFY_CLIENT_SECRET", shop.store.clientSecret);
    state.fetch = ((url, init) => (new URL(url).host === SHOP_B ? shopB.fetch(url, init) : shop.fetch(url, init))) as FetchLike;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("a Shopify-route account choosing Pro is sent to Shopify's confirmation URL and Stripe is never called", async () => {
    forbidStripe();
    await install(shop);
    await linkedSite("a.example", SHOP, new Date("2026-12-02T00:00:00Z"));
    const err = await choose({ plan: "pro", interval: "year" }).then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/^REDIRECT:https:\/\//);
    const url = err!.message.slice("REDIRECT:".length);
    expect(new URL(url).hostname === "admin.shopify.com" || new URL(url).hostname === SHOP).toBe(true);
    expect(created(shop)).toHaveLength(1);
    expect(created(shop)[0]!.variables).toMatchObject({ name: "HUI Pro (annual)", returnUrl: `https://huiformula.com/api/shopify/billing/return?shop=${SHOP}` });
    expect(stripeCalls()).toBe(0);
  });

  it("a Stripe-route account reaches Checkout as before", async () => {
    await expect(choose({ plan: "pro", interval: "month" })).rejects.toThrow("REDIRECT:https://checkout.stripe.com/c/pay/cs_1");
    expect(stripe.checkout.sessions.create.mock.calls[0]![0].line_items).toEqual([{ price: "price_hui_pro_monthly", quantity: 1 }]);
  });

  it("a Stripe subscriber choosing a plan changes the subscription in place, not a second Checkout", async () => {
    await db.insert(billingCustomers).values({ accountId: "acct", stripeCustomerId: "cus_old" });
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "year" });
    stripe.subscriptions.retrieve.mockResolvedValue({
      id: "sub_1",
      customer: "cus_old",
      status: "active",
      items: { data: [{ id: "si_base", quantity: 1, price: { id: "price_hui_pro_annual", lookup_key: "hui_pro_annual" } }] },
    });
    await expect(choose({ plan: "pro", interval: "year" })).rejects.toThrow("REDIRECT:/dashboard/billing?plan=unchanged");
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("a posted shop that is not the account's is ignored", async () => {
    forbidStripe();
    await install(shop);
    await install(shopB);
    await linkedSite("a.example", SHOP, new Date("2026-12-02T00:00:00Z"));
    // B is installed but linked to another account's site.
    const [other] = await db.insert(sites).values({ accountId: "other", url: "https://b.example/", domain: "b.example" }).returning();
    await db.insert(connections).values({ siteId: other.id, platform: "shopify", status: "active", shopDomain: SHOP_B, secretEnc: "", capabilities: [] });
    await expect(choose({ plan: "pro", interval: "month", shop: SHOP_B })).rejects.toThrow(/^REDIRECT:https:\/\//);
    expect(created(shopB)).toHaveLength(0);
    expect(created(shop)).toHaveLength(1);
  });

  it("with two own stores, a posted shop that is not the account's still asks which store", async () => {
    forbidStripe();
    await install(shop);
    await install(shopB);
    await linkedSite("a.example", SHOP, new Date("2026-12-02T00:00:00Z"));
    await linkedSite("b.example", SHOP_B, new Date("2026-12-03T00:00:00Z"));
    for (const posted of ["someone-else.myshopify.com", "https://evil.example"]) {
      expect(await choose({ plan: "pro", interval: "month", shop: posted })).toMatchObject({ error: "needs_store" });
    }
    expect(created(shop)).toHaveLength(0);
    expect(created(shopB)).toHaveLength(0);
    expect(fakeCalls()).toBe(0);
  });

  it("a Stripe subscriber asking to move with no installed linked store gets needs_store, not a Stripe change", async () => {
    await db.insert(billingCustomers).values({ accountId: "acct", stripeCustomerId: "cus_old" });
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "year" });
    // An uninstalled store linked to a site gives no store to move to.
    await install(shop, { status: "uninstalled" });
    await linkedSite("a.example", SHOP, new Date("2026-12-02T00:00:00Z"));
    forbidStripe();
    expect(await choose({ plan: "agency", interval: "year", move: "true" })).toMatchObject({ error: "needs_store" });
    expect(stripeCalls()).toBe(0);
    expect(fakeCalls()).toBe(0);
  });

  describe("an account billed by Shopify that still has a Stripe customer (after a move)", () => {
    beforeEach(async () => {
      await install(shop, { billingStatus: "active", billingPlan: "pro", billingInterval: "year", billingSubscriptionId: "gid://shopify/AppSubscription/1" });
      await linkedSite("a.example", SHOP, new Date("2026-12-02T00:00:00Z"));
      await db.insert(billingCustomers).values({ accountId: "acct", stripeCustomerId: "cus_old" });
      await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "year" });
      forbidStripe();
    });

    it("never reaches the Stripe portal", async () => {
      await expect(openBillingPortal()).rejects.toThrow(/^REDIRECT:\/dashboard\/billing$/);
      expect(stripeCalls()).toBe(0);
    });

    it("never reaches a Stripe plan change", async () => {
      await expect(changePlan(form("agency", "year"))).rejects.toThrow(/^REDIRECT:\/dashboard\/billing$/);
      expect(stripeCalls()).toBe(0);
    });
  });

  it("with a billing store the charge goes to that store whatever shop is posted", async () => {
    forbidStripe();
    await install(shop);
    await install(shopB, { billingStatus: "active", billingPlan: "starter", billingInterval: "month", billingSubscriptionId: "gid://shopify/AppSubscription/1" });
    await linkedSite("a.example", SHOP, new Date("2026-12-02T00:00:00Z"));
    await linkedSite("b.example", SHOP_B, new Date("2026-12-03T00:00:00Z"));
    await expect(choose({ plan: "pro", interval: "month", shop: SHOP })).rejects.toThrow(/^REDIRECT:https:\/\//);
    expect(created(shop)).toHaveLength(0);
    expect(created(shopB)).toHaveLength(1);
  });

  it("two linked stores and no choice asks which store", async () => {
    forbidStripe();
    await install(shop);
    await install(shopB);
    await linkedSite("a.example", SHOP, new Date("2026-12-02T00:00:00Z"));
    await linkedSite("b.example", SHOP_B, new Date("2026-12-03T00:00:00Z"));
    const result = await choose({ plan: "pro", interval: "month" });
    expect(result).toMatchObject({ error: "needs_store" });
    expect(result && "message" in result && result.message).toBeTruthy();
    expect(created(shop)).toHaveLength(0);
    expect(created(shopB)).toHaveLength(0);
    // Choosing one of them goes on.
    await expect(choose({ plan: "pro", interval: "month", shop: SHOP_B })).rejects.toThrow(/^REDIRECT:https:\/\//);
    expect(created(shopB)).toHaveLength(1);
  });

  it("Agency over 10 sites returns confirm_pause_required until confirmPause is posted", async () => {
    forbidStripe();
    await install(shop);
    await linkedSite("a.example", SHOP, new Date("2026-12-02T00:00:00Z"));
    await db.insert(sites).values(Array.from({ length: 10 }, (_, i) => ({ accountId: "acct", url: `https://s${i}.com`, domain: `s${i}.com` })));
    const result = await choose({ plan: "agency", interval: "month" });
    expect(result).toEqual({ error: "confirm_pause_required", message: expect.stringContaining("10 sites") });
    expect(created(shop)).toHaveLength(0);
    await expect(choose({ plan: "agency", interval: "month", confirmPause: "on" })).rejects.toThrow(/^REDIRECT:https:\/\//);
    expect(created(shop)).toHaveLength(1);
  });

  it("a Stripe subscriber with a linked store moves the plan to Shopify only when asking to move", async () => {
    await install(shop);
    await linkedSite("a.example", SHOP, new Date("2026-12-02T00:00:00Z"));
    await db.insert(billingCustomers).values({ accountId: "acct", stripeCustomerId: "cus_old" });
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "year" });
    forbidStripe();
    await expect(choose({ plan: "pro", interval: "year", move: "true" })).rejects.toThrow(/^REDIRECT:https:\/\//);
    expect(created(shop)).toHaveLength(1);
    expect(stripeCalls()).toBe(0);
  });

  it("startCheckout makes no Stripe call for a Shopify-route account and redirects to the picker", async () => {
    forbidStripe();
    await install(shop);
    await linkedSite("a.example", SHOP, new Date("2026-12-02T00:00:00Z"));
    await expect(startCheckout(form("agency", "year"))).rejects.toThrow(/^REDIRECT:\/dashboard\/billing\/plan\?plan=agency&interval=year$/);
    await expect(startCheckout(form("enterprise", "year"))).rejects.toThrow(/^REDIRECT:\/dashboard\/billing\/plan\?interval=year$/);
    await expect(startCheckout(form("pro", "https://evil.example"))).rejects.toThrow(/^REDIRECT:\/dashboard\/billing\/plan\?plan=pro$/);
    // Before Stripe is set up too: a Shopify charge needs no Stripe.
    state.configured = false;
    await expect(startCheckout(form("pro", "month"))).rejects.toThrow(/^REDIRECT:\/dashboard\/billing\/plan\?plan=pro&interval=month$/);
    expect(stripeCalls()).toBe(0);
    expect(created(shop)).toHaveLength(0);
  });

  it("a Stripe subscriber with a linked store still reaches the portal", async () => {
    await install(shop);
    await linkedSite("a.example", SHOP, new Date("2026-12-02T00:00:00Z"));
    await db.insert(billingCustomers).values({ accountId: "acct", stripeCustomerId: "cus_old" });
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "year" });
    await expect(openBillingPortal()).rejects.toThrow("REDIRECT:https://billing.stripe.com/p/session/1");
  });

  it("an invalid plan or interval is rejected before any request", async () => {
    forbidStripe();
    await install(shop);
    await linkedSite("a.example", SHOP, new Date("2026-12-02T00:00:00Z"));
    for (const fields of [{ plan: "enterprise", interval: "month" }, { plan: "pro", interval: "weekly" }, { plan: "agency_extra_site", interval: "year" }, {}] as Record<string, string>[]) {
      expect(await choose(fields)).toMatchObject({ error: "invalid_plan" });
    }
    expect(shop.graphqlCalls()).toHaveLength(0);
    expect(stripeCalls()).toBe(0);
  });

  it("signed out goes to sign-in; an unverified email gets nothing", async () => {
    forbidStripe();
    state.user = null;
    await expect(choose({ plan: "pro", interval: "month" })).rejects.toThrow("REDIRECT:/sign-in?next=/dashboard/billing/plan");
    state.user = { id: "acct", email: "me@example.com", emailVerified: false };
    expect(await choose({ plan: "pro", interval: "month" })).toMatchObject({ error: "verify_email" });
    expect(stripeCalls()).toBe(0);
  });
});
