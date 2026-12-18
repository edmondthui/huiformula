import { cleanup, render as rtlRender } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, shopifyPlanRemainders, sites, subscriptions } from "@/lib/db/schema";
import type { PlanPickerProps } from "@/components/billing/plan-picker";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; email: string; emailVerified: boolean } | null,
  pass: null as unknown,
  props: null as unknown,
}));
class Redirect extends Error { constructor(readonly to: string) { super(to); } }
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Redirect(to); } }));
vi.mock("@/lib/connectors/shopify-link", () => ({ storeFromPass: async () => state.pass }));
const stripe = vi.hoisted(() => ({ subscriptions: { retrieve: vi.fn() } }));
const billing = vi.hoisted(() => ({ configured: true }));
vi.mock("@/lib/billing/stripe", () => ({
  getStripe: () => {
    if (!billing.configured) throw new Error("Stripe is not configured");
    return stripe;
  },
  isBillingConfigured: () => billing.configured,
}));
vi.mock("@/components/billing/plan-picker", async (orig) => ({
  ...(await orig<typeof import("@/components/billing/plan-picker")>()),
  PlanPicker: (p: unknown) => {
    state.props = p;
    return null;
  },
}));

import { PlanPickerContent } from "@/components/billing/plan-picker-content";

const SHOP = "dev-test.myshopify.com";
const END = new Date("2099-01-15T12:00:00Z");

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "me@example.com", emailVerified: true };
  state.pass = null;
  state.props = null;
  billing.configured = true;
  stripe.subscriptions.retrieve.mockReset().mockResolvedValue({ id: "sub_1", discounts: [] });
});

async function site(domain: string): Promise<string> {
  const [row] = await db.insert(sites).values({ accountId: "acct", url: `https://${domain}/`, domain }).returning();
  return row.id;
}
async function store(shopDomain: string, opts: { billingStatus?: "active" | "none"; status?: "active" | "error"; plan?: "starter" | "pro" | "agency"; shopName?: string | null; test?: boolean } = {}) {
  await db.insert(shopifyInstallations).values({
    shopDomain,
    shopName: opts.shopName === undefined ? "Dev Test" : opts.shopName,
    shopGid: "gid://shopify/Shop/1",
    accessEnc: "shpat_secret",
    appId: "fake",
    status: opts.status ?? "active",
    installedAt: new Date("2026-01-01T00:00:00Z"),
    billingPlan: opts.billingStatus === "none" ? null : (opts.plan ?? "pro"),
    billingStatus: opts.billingStatus ?? "active",
    billingInterval: "month",
    billingPeriodEnd: END,
    billingSubscriptionId: "gid://shopify/AppSubscription/9",
    billingTest: opts.test ?? false,
  });
}
/** Links get increasing times, so "linked first" never ties within a millisecond. */
let linkCount = 0;
async function linked(domain: string, shopDomain: string) {
  const id = await site(domain);
  await db.insert(connections).values({ siteId: id, platform: "shopify", status: "active", shopDomain, secretEnc: "", capabilities: [], createdAt: new Date(Date.UTC(2026, 11, 1) + linkCount++ * 1000) });
}

const expectNoSecrets = (p: PlanPickerProps) => {
  const json = JSON.stringify(p);
  expect(json).not.toContain("shpat_");
  expect(json).not.toContain("gid://");
};

const render = async (query: Record<string, string> = {}) => {
  cleanup();
  rtlRender(await PlanPickerContent({ searchParams: Promise.resolve(query) }));
  return state.props as PlanPickerProps;
};

describe("/dashboard/billing/plan", () => {
  it("signed out goes to sign-in", async () => {
    state.user = null;
    await expect(render()).rejects.toMatchObject({ to: "/sign-in?next=/dashboard/billing/plan" });
  });

  it("an account with only a store pass is sent to link the store", async () => {
    state.pass = { store: { shopDomain: SHOP }, linkedSiteId: null };
    await expect(render()).rejects.toMatchObject({ to: "/shopify/link" });
  });

  it("Stripe route: the account's Stripe plan is current, with a valid preselection only", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "year" });
    const p = await render({ plan: "agency", interval: "month" });
    expect(p.route).toBe("stripe");
    expect(p.current).toEqual({ plan: "pro", interval: "year" });
    expect(p.preselect).toEqual({ plan: "agency", interval: "month" });
    expect(p.plans.map((x) => [x.id, x.monthlyUsd, x.yearlyUsd, x.sites])).toEqual([
      ["starter", 49, 490, 1],
      ["pro", 129, 1290, 5],
      ["agency", 279, 2790, 10],
    ]);
    expect((await render({ plan: "gold", interval: "month" })).preselect).toBeNull();
  });

  it("Shopify route with a billing store: its name, the current plan, a waiting change", async () => {
    await store(SHOP, { plan: "starter" });
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: END });
    await linked("store.com", SHOP);
    const p = await render();
    expect(p.route).toBe("shopify");
    expect(p.billingShopName).toBe("Dev Test");
    expect(p.current).toEqual({ plan: "pro", interval: "month" });
    expect(p.changesTo).toEqual({ plan: "starter", date: "January 15, 2099" });
    expect(p.remainderUntil).toBeNull();
    expect(p.change).toEqual({ live: { plan: "starter", interval: "month" }, kept: { plan: "pro", interval: "month" }, locked: false, keptUntil: "January 15, 2099", nextCharge: "January 15, 2099", test: false });
    const json = JSON.stringify(p);
    expect(json).not.toContain("shpat_");
    expect(json).not.toContain("gid://");
  });

  it("Shopify route, no plan, two stores: both offered, one marked for reinstall; Agency over 10 sites warns", async () => {
    await store(SHOP, { billingStatus: "none" });
    await store("broken.myshopify.com", { billingStatus: "none", status: "error", shopName: null });
    await linked("store.com", SHOP);
    await linked("broken.com", "broken.myshopify.com");
    for (let i = 0; i < 10; i++) await site(`s${i}.com`);
    const p = await render();
    expect(p.route).toBe("shopify");
    expect(p.billingShopName).toBeNull();
    expect(p.current).toBeNull();
    expect(p.stores).toEqual([
      { shopDomain: SHOP, shopName: "Dev Test", needsReinstall: false },
      { shopDomain: "broken.myshopify.com", shopName: null, needsReinstall: true },
    ]);
    expect(p.pauseWarning).toEqual({ count: 2, date: null });
    expectNoSecrets(p);
  });

  it("a card subscriber moving to Shopify: the move, the card plan's end for the pause line, the founding discount", async () => {
    stripe.subscriptions.retrieve.mockResolvedValue({ id: "sub_1", discounts: [{ id: "di_1", source: { type: "coupon", coupon: "founding-agency" } }] });
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "agency", interval: "year", currentPeriodEnd: new Date("2099-03-05T12:00:00Z") });
    await store(SHOP, { billingStatus: "none" });
    await linked("store.com", SHOP);
    for (let i = 0; i < 11; i++) await site(`s${i}.com`);
    expect((await render()).route).toBe("stripe");
    const p = await render({ move: "1", plan: "agency", interval: "year" });
    expect(p.route).toBe("shopify");
    expect(p.move).toEqual({ founding: true });
    expect(p.current).toEqual({ plan: "agency", interval: "year" });
    expect(p.pauseWarning).toEqual({ count: 2, date: "March 5, 2099" });
    expectNoSecrets(p);
  });

  it("a move with Stripe not configured never calls Stripe and assumes no founding discount", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "agency", interval: "year" });
    await store(SHOP, { billingStatus: "none" });
    await linked("store.com", SHOP);
    billing.configured = false;
    const p = await render({ move: "1" });
    expect(p.route).toBe("shopify");
    expect(p.move).toEqual({ founding: false });
    expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
  });

  it("a test charge is the current plan of its own store only, and a real store can still be picked", async () => {
    await store(SHOP, { plan: "pro", test: true });
    await linked("store.com", SHOP);
    const alone = await render();
    expect(alone).toMatchObject({ billingShopName: "Dev Test", change: { live: { plan: "pro" }, test: true } });
    await store("real.myshopify.com", { billingStatus: "none", shopName: "Real" });
    await linked("real.com", "real.myshopify.com");
    const p = await render();
    expect(p).toMatchObject({ current: null, billingShopName: null, change: null });
    expect(p.stores.map((s) => [s.shopName, s.change?.live?.plan ?? null, s.change?.test ?? null])).toEqual([["Dev Test", "pro", true], ["Real", null, null]]);
    expectNoSecrets(p);
  });

  it("a card plan beside a test charge: the card plan's picker, and the test store's with ?move=1", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "starter", interval: "month" });
    await store(SHOP, { plan: "agency", test: true });
    await linked("store.com", SHOP);
    expect((await render()).route).toBe("stripe");
    expect(await render({ move: "1" })).toMatchObject({ route: "shopify", change: { live: { plan: "agency" }, test: true } });
  });
});
