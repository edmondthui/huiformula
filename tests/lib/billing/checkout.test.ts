import { beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";
import type { Db } from "@/lib/db/client";
import { billingCustomers, connections, sites, subscriptions } from "@/lib/db/schema";
import {
  isCouponRejected,
  activeSiteCount,
  buildCheckoutParams,
  checkoutIdentifier,
  createExclusiveCheckoutSession,
  foundingCouponValid,
  getOrCreateCustomer,
  hasAccessSubscription,
  IN_LOCK_STRIPE_OPTIONS,
} from "@/lib/billing/checkout";
import { lookupKey, type Interval, type PlanId } from "@/lib/billing/plans";
import { createTestDb } from "../../helpers/db";

const priceIds: Record<string, string> = {
  [lookupKey("starter", "month")]: "price_starter_m",
  [lookupKey("starter", "year")]: "price_starter_y",
  [lookupKey("pro", "month")]: "price_pro_m",
  [lookupKey("pro", "year")]: "price_pro_y",
  [lookupKey("agency", "month")]: "price_agency_m",
  [lookupKey("agency", "year")]: "price_agency_y",
  [lookupKey("agency_extra_site", "month")]: "price_extra_m",
  [lookupKey("agency_extra_site", "year")]: "price_extra_y",
};

const build = (plan: PlanId, interval: Interval, activeSites = 0, foundingValid = true) =>
  buildCheckoutParams({
    customerId: "cus_1",
    accountId: "acct_1",
    plan,
    interval,
    activeSites,
    priceIds,
    foundingValid,
    baseUrl: "https://huiformula.com",
    identifier: "hui-checkout-abcdefgh",
  });

describe("buildCheckoutParams", () => {
  it("starter monthly: one line item, promotion codes allowed, no discounts", () => {
    const p = build("starter", "month");
    expect(p.line_items).toEqual([{ price: "price_starter_m", quantity: 1 }]);
    expect(p.allow_promotion_codes).toBe(true);
    expect(p).not.toHaveProperty("discounts");
  });

  it("agency annual with 14 active sites and a valid founding coupon: extra qty 4, coupon applied, no promotion codes", () => {
    const p = build("agency", "year", 14, true);
    expect(p.line_items).toEqual([
      { price: "price_agency_y", quantity: 1 },
      { price: "price_extra_y", quantity: 4 },
    ]);
    expect(p.discounts).toEqual([{ coupon: "founding-agency" }]);
    expect(p).not.toHaveProperty("allow_promotion_codes");
  });

  it("agency annual with the founding coupon invalid: no discounts, promotion codes allowed", () => {
    const p = build("agency", "year", 14, false);
    expect(p).not.toHaveProperty("discounts");
    expect(p.allow_promotion_codes).toBe(true);
  });

  it("agency monthly never gets the founding coupon; 10 sites means no extra-site item", () => {
    const p = build("agency", "month", 10, true);
    expect(p).not.toHaveProperty("discounts");
    expect(p.allow_promotion_codes).toBe(true);
    expect(p.line_items).toEqual([{ price: "price_agency_m", quantity: 1 }]);
  });

  it("pro annual with many sites: base item only (extra sites are Agency-only)", () => {
    expect(build("pro", "year", 14).line_items).toEqual([{ price: "price_pro_y", quantity: 1 }]);
  });

  it("subscription mode, account linkage, urls and identifier; never payment_method_types or automatic_tax", () => {
    const p = build("pro", "month");
    expect(p.mode).toBe("subscription");
    expect(p.customer).toBe("cus_1");
    expect(p.client_reference_id).toBe("acct_1");
    expect(p.subscription_data?.metadata).toEqual({ accountId: "acct_1" });
    expect(p.success_url).toBe("https://huiformula.com/billing/success?session_id={CHECKOUT_SESSION_ID}");
    expect(p.cancel_url).toBe("https://huiformula.com/pricing");
    expect(p.integration_identifier).toBe("hui-checkout-abcdefgh");
    expect(p).not.toHaveProperty("payment_method_types");
    expect(p).not.toHaveProperty("automatic_tax");
  });

  it("requires Terms consent and says above the pay button that the plan renews until cancelled", () => {
    for (const [interval, every] of [["month", "month"], ["year", "year"]] as const) {
      for (const p of [build("pro", interval), build("agency", interval)]) {
        expect(p.consent_collection).toEqual({ terms_of_service: "required" });
        expect((p.custom_text?.submit as { message?: string } | undefined)?.message).toBe(`Your plan renews automatically every ${every} until you cancel. Cancel anytime in Billing.`);
      }
    }
  });

  it("throws when a needed price id is missing (catalog not set up)", () => {
    expect(() => buildCheckoutParams({ ...{ customerId: "c", accountId: "a", activeSites: 0, foundingValid: false, baseUrl: "https://x", identifier: "i" }, plan: "pro", interval: "month", priceIds: {} })).toThrow();
    const noExtra = { ...priceIds };
    delete noExtra[lookupKey("agency_extra_site", "year")];
    expect(() => buildCheckoutParams({ customerId: "c", accountId: "a", activeSites: 12, foundingValid: false, baseUrl: "https://x", identifier: "i", plan: "agency", interval: "year", priceIds: noExtra })).toThrow();
  });
});

describe("checkoutIdentifier", () => {
  it("is hui-checkout- plus 8 random lowercase letters", () => {
    const a = checkoutIdentifier();
    expect(a).toMatch(/^hui-checkout-[a-z]{8}$/);
    const many = new Set(Array.from({ length: 20 }, () => checkoutIdentifier()));
    expect(many.size).toBeGreaterThan(1);
  });
});

describe("foundingCouponValid", () => {
  const stripeWith = (retrieve: () => Promise<unknown>) => ({ coupons: { retrieve: vi.fn(retrieve) } }) as unknown as Stripe;

  it("reads coupon.valid for founding-agency", async () => {
    const s = stripeWith(async () => ({ id: "founding-agency", valid: true }));
    expect(await foundingCouponValid(s)).toBe(true);
    expect(s.coupons.retrieve).toHaveBeenCalledWith("founding-agency");
    expect(await foundingCouponValid(stripeWith(async () => ({ id: "founding-agency", valid: false })))).toBe(false);
  });

  it("treats a missing coupon as invalid", async () => {
    const err = Object.assign(new Error("No such coupon"), { code: "resource_missing" });
    expect(await foundingCouponValid(stripeWith(async () => { throw err; }))).toBe(false);
  });

  it("rethrows other Stripe errors", async () => {
    const err = Object.assign(new Error("boom"), { code: "api_error" });
    await expect(foundingCouponValid(stripeWith(async () => { throw err; }))).rejects.toThrow("boom");
  });
});

describe("db helpers", () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });

  it("getOrCreateCustomer creates one Stripe customer with metadata.accountId and reuses it", async () => {
    const create = vi.fn(async () => ({ id: "cus_new" }));
    const list = vi.fn(async () => ({ data: [] }));
    const stripe = { customers: { create, list } } as unknown as Stripe;
    const user = { id: "acct_1", email: "me@example.com", emailVerified: true };
    expect(await getOrCreateCustomer(db, stripe, user)).toBe("cus_new");
    expect(await getOrCreateCustomer(db, stripe, user)).toBe("cus_new");
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ email: "me@example.com", metadata: { accountId: "acct_1" } }),
      { idempotencyKey: expect.stringMatching(/^billing-customer:acct_1:[0-9a-f-]{36}$/), ...IN_LOCK_STRIPE_OPTIONS },
    );
    expect(await db.select().from(billingCustomers)).toEqual([expect.objectContaining({ accountId: "acct_1", stripeCustomerId: "cus_new" })]);
  });

  it("getOrCreateCustomer: each creation uses a fresh idempotency key (a deleted customer is never replayed)", async () => {
    let n = 0;
    const create = vi.fn(async () => ({ id: `cus_${++n}` }));
    const list = vi.fn(async () => ({ data: [] }));
    const stripe = { customers: { create, list } } as unknown as Stripe;
    const user = { id: "acct_1", email: "me@example.com" };
    expect(await getOrCreateCustomer(db, stripe, user)).toBe("cus_1");
    // The customer was deleted in Stripe and the link removed: the next attempt creates a new one.
    await db.delete(billingCustomers);
    expect(await getOrCreateCustomer(db, stripe, user)).toBe("cus_2");
    const keys = create.mock.calls.map((c) => (c as unknown[])[1] as { idempotencyKey: string }).map((o) => o.idempotencyKey);
    expect(new Set(keys).size).toBe(2);
  });

  it("getOrCreateCustomer reuses a live customer already tagged with the account (crash between create and insert)", async () => {
    const create = vi.fn();
    const list = vi.fn(async () => ({ data: [{ id: "cus_someone", metadata: {} }, { id: "cus_orphan", metadata: { accountId: "acct_1" } }] }));
    const stripe = { customers: { create, list } } as unknown as Stripe;
    expect(await getOrCreateCustomer(db, stripe, { id: "acct_1", email: "me@example.com" })).toBe("cus_orphan");
    expect(list).toHaveBeenCalledWith({ email: "me@example.com", limit: 100 }, IN_LOCK_STRIPE_OPTIONS);
    expect(create).not.toHaveBeenCalled();
    expect(await db.select().from(billingCustomers)).toEqual([expect.objectContaining({ accountId: "acct_1", stripeCustomerId: "cus_orphan" })]);
  });

  it("getOrCreateCustomer reuses an existing billing_customers row without calling Stripe", async () => {
    await db.insert(billingCustomers).values({ accountId: "acct_1", stripeCustomerId: "cus_old" });
    const create = vi.fn();
    const stripe = { customers: { create } } as unknown as Stripe;
    expect(await getOrCreateCustomer(db, stripe, { id: "acct_1", email: "me@example.com" })).toBe("cus_old");
    expect(create).not.toHaveBeenCalled();
  });

  it("concurrent getOrCreateCustomer calls create exactly one customer", async () => {
    let n = 0;
    const create = vi.fn(async () => ({ id: `cus_${++n}` }));
    const stripe = { customers: { create, list: vi.fn(async () => ({ data: [] })) } } as unknown as Stripe;
    const user = { id: "acct_1", email: "me@example.com", emailVerified: true };
    const ids = await Promise.all([getOrCreateCustomer(db, stripe, user), getOrCreateCustomer(db, stripe, user)]);
    expect(new Set(ids).size).toBe(1);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("activeSiteCount ignores paused sites and other accounts", async () => {
    await db.insert(sites).values([
      { accountId: "acct_1", url: "https://a.com", domain: "a.com" },
      { accountId: "acct_1", url: "https://b.com", domain: "b.com" },
      { accountId: "acct_1", url: "https://c.com", domain: "c.com", pausedAt: new Date() },
      { accountId: "other", url: "https://d.com", domain: "d.com" },
    ]);
    expect(await activeSiteCount(db, "acct_1")).toBe(2);
  });

  it("activeSiteCount leaves out sites billed by Shopify", async () => {
    const [, b] = await db.insert(sites).values([
      { accountId: "acct_1", url: "https://a.com", domain: "a.com" },
      { accountId: "acct_1", url: "https://b.com", domain: "b.com" },
    ]).returning();
    await db.insert(connections).values({ siteId: b.id, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    expect(await activeSiteCount(db, "acct_1")).toBe(1);
    // A cut link counts again.
    await db.update(connections).set({ status: "disconnected" });
    expect(await activeSiteCount(db, "acct_1")).toBe(2);
  });

  it("hasAccessSubscription is true only for active, trialing or past_due", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct_1", status: "canceled", plan: "pro", interval: "month" });
    expect(await hasAccessSubscription(db, "acct_1")).toBe(false);
    await db.insert(subscriptions).values({ id: "sub_2", accountId: "acct_1", status: "past_due", plan: "pro", interval: "month" });
    expect(await hasAccessSubscription(db, "acct_1")).toBe(true);
  });
});

describe("createExclusiveCheckoutSession", () => {
  type Sess = { id: string; status: "open" | "expired" | "complete"; customer: string; url: string };

  /** In-memory Stripe Checkout fake: list(status: open) / expire / retrieve / create. */
  function fakeStripe() {
    const sessions: Sess[] = [];
    const subs: { id: string; status: string; customer: string }[] = [];
    const log: string[] = [];
    let n = 0;
    const api = {
      subscriptions: {
        list: vi.fn(async (p: { customer: string; status: string }) => ({ data: subs.filter((x) => x.customer === p.customer) })),
      },
      checkout: {
        sessions: {
          list: vi.fn(async (p: { customer: string; status: string }) => ({ data: sessions.filter((s) => s.customer === p.customer && s.status === p.status) })),
          expire: vi.fn(async (id: string) => {
            const s = sessions.find((x) => x.id === id)!;
            if (s.status !== "open") throw Object.assign(new Error("not open"), { type: "StripeInvalidRequestError" });
            s.status = "expired";
            log.push(`expire:${id}`);
            return s;
          }),
          retrieve: vi.fn(async (id: string) => sessions.find((x) => x.id === id)!),
          create: vi.fn(async (p: { customer: string }) => {
            const s: Sess = { id: `cs_${++n}`, status: "open", customer: p.customer, url: `https://checkout.stripe.com/${n}` };
            sessions.push(s);
            log.push(`create:${s.id}`);
            return s;
          }),
        },
      },
    };
    return { stripe: api as unknown as Stripe, api, sessions, subs, log };
  }

  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  const params = { ...build("pro", "month"), customer: "cus_1" };
  const created = async (p: Promise<Awaited<ReturnType<typeof createExclusiveCheckoutSession>>>) => {
    const r = await p;
    if (r.kind !== "created") throw new Error(`expected a session, got ${r.kind}`);
    return r.session;
  };

  it("two sequential checkouts: the first session is expired before the second is created", async () => {
    const f = fakeStripe();
    const first = await created(createExclusiveCheckoutSession(db, f.stripe, "acct_1", params));
    const second = await created(createExclusiveCheckoutSession(db, f.stripe, "acct_1", params));
    expect(f.log).toEqual([`create:${first.id}`, `expire:${first.id}`, `create:${second.id}`]);
    expect(f.sessions.filter((s) => s.status === "open").map((s) => s.id)).toEqual([second.id]);
    expect(f.api.checkout.sessions.list).toHaveBeenCalledWith({ customer: "cus_1", status: "open", limit: 10 }, IN_LOCK_STRIPE_OPTIONS);
  });

  it("every Stripe call made under the lock is bounded: 5 s timeout, no network retries", async () => {
    expect(IN_LOCK_STRIPE_OPTIONS).toEqual({ timeout: 5_000, maxNetworkRetries: 0 });
    const f = fakeStripe();
    f.sessions.push({ id: "cs_old", status: "open", customer: "cus_1", url: "u" }, { id: "cs_gone", status: "open", customer: "cus_1", url: "u" });
    f.api.checkout.sessions.expire.mockImplementationOnce(async (id: string) => f.sessions.find((x) => x.id === id)!);
    f.api.checkout.sessions.expire.mockImplementationOnce(async () => {
      f.sessions[1]!.status = "expired";
      throw Object.assign(new Error("already expired"), { type: "StripeInvalidRequestError" });
    });
    await created(createExclusiveCheckoutSession(db, f.stripe, "acct_1", params));
    const calls = [f.api.checkout.sessions.list, f.api.checkout.sessions.expire, f.api.checkout.sessions.retrieve, f.api.checkout.sessions.create, f.api.subscriptions.list].flatMap((m) => m.mock.calls as unknown[][]);
    expect(calls.length).toBeGreaterThanOrEqual(6);
    for (const args of calls) expect(args.at(-1)).toEqual(IN_LOCK_STRIPE_OPTIONS);
  });

  it("a Stripe timeout under the lock surfaces as an error (the action shows its error path)", async () => {
    const f = fakeStripe();
    f.api.subscriptions.list.mockRejectedValueOnce(Object.assign(new Error("Request aborted due to timeout"), { type: "StripeConnectionError" }));
    await expect(createExclusiveCheckoutSession(db, f.stripe, "acct_1", params)).rejects.toThrow("timeout");
    expect(f.api.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("concurrent checkouts still leave exactly one open session", async () => {
    const f = fakeStripe();
    await Promise.all([
      createExclusiveCheckoutSession(db, f.stripe, "acct_1", params),
      createExclusiveCheckoutSession(db, f.stripe, "acct_1", params),
    ]);
    expect(f.sessions.filter((s) => s.status === "open")).toHaveLength(1);
  });

  it("a session paid in another tab (expire fails, session now complete) aborts: no new session", async () => {
    const f = fakeStripe();
    f.sessions.push({ id: "cs_old", status: "open", customer: "cus_1", url: "u" });
    f.api.checkout.sessions.expire.mockImplementationOnce(async () => {
      f.sessions[0]!.status = "complete";
      throw Object.assign(new Error("already complete"), { type: "StripeInvalidRequestError" });
    });
    expect(await createExclusiveCheckoutSession(db, f.stripe, "acct_1", params)).toEqual({ kind: "already_subscribed" });
    expect(f.api.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("a session that completed before the list call, with the mirror still empty: Stripe's live subscription aborts", async () => {
    const f = fakeStripe();
    f.sessions.push({ id: "cs_paid", status: "complete", customer: "cus_1", url: "u" });
    f.subs.push({ id: "sub_1", status: "active", customer: "cus_1" });
    expect(await hasAccessSubscription(db, "acct_1")).toBe(false); // mirror lags the webhook
    expect(await createExclusiveCheckoutSession(db, f.stripe, "acct_1", params)).toEqual({ kind: "already_subscribed" });
    expect(f.api.subscriptions.list).toHaveBeenCalledWith({ customer: "cus_1", status: "all", limit: 100 }, IN_LOCK_STRIPE_OPTIONS);
    expect(f.api.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("past_due and trialing in Stripe also abort; canceled or incomplete do not", async () => {
    for (const status of ["past_due", "trialing"]) {
      const f = fakeStripe();
      f.subs.push({ id: "sub_1", status, customer: "cus_1" });
      expect((await createExclusiveCheckoutSession(db, f.stripe, "acct_1", params)).kind).toBe("already_subscribed");
    }
    const f = fakeStripe();
    f.subs.push({ id: "sub_1", status: "canceled", customer: "cus_1" }, { id: "sub_2", status: "incomplete_expired", customer: "cus_1" });
    expect((await createExclusiveCheckoutSession(db, f.stripe, "acct_1", params)).kind).toBe("created");
  });

  it("an expire error on a session that already expired is ignored and checkout proceeds", async () => {
    const f = fakeStripe();
    f.sessions.push({ id: "cs_old", status: "open", customer: "cus_1", url: "u" });
    f.api.checkout.sessions.expire.mockImplementationOnce(async () => {
      f.sessions[0]!.status = "expired";
      throw Object.assign(new Error("already expired"), { type: "StripeInvalidRequestError" });
    });
    expect((await createExclusiveCheckoutSession(db, f.stripe, "acct_1", params)).kind).toBe("created");
  });

  it("rethrows an expire error when the session is still open, and creates nothing", async () => {
    const f = fakeStripe();
    f.sessions.push({ id: "cs_old", status: "open", customer: "cus_1", url: "u" });
    f.api.checkout.sessions.expire.mockRejectedValueOnce(Object.assign(new Error("api down"), { type: "StripeAPIError" }));
    await expect(createExclusiveCheckoutSession(db, f.stripe, "acct_1", params)).rejects.toThrow("api down");
    expect(f.api.checkout.sessions.create).not.toHaveBeenCalled();
  });
});

describe("isCouponRejected", () => {
  const stripeErr = (code: string, param?: string) => Object.assign(new Error("x"), { type: "StripeInvalidRequestError", code, param });
  it("matches an expired coupon or a discounts param error", () => {
    expect(isCouponRejected(stripeErr("coupon_expired"))).toBe(true);
    expect(isCouponRejected(stripeErr("parameter_invalid_string", "discounts[0][coupon]"))).toBe(true);
  });
  it("ignores other Stripe errors and non-Stripe errors", () => {
    expect(isCouponRejected(stripeErr("resource_missing", "line_items[0][price]"))).toBe(false);
    expect(isCouponRejected(Object.assign(new Error("x"), { code: "coupon_expired" }))).toBe(false);
    expect(isCouponRejected(null)).toBe(false);
  });
});
