import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, shopifyPlanRemainders, sites, subscriptions, user } from "@/lib/db/schema";
import {
  ACCESS_STATUSES,
  aiKeyAllowed,
  getAccountEntitlement,
  getAccountEntitlementById,
  getPaidState,
  getSiteEntitlement,
  getSiteEntitlementById,
  hasPaidAccess,
  latestSubscription,
  shopifyWriteAllowed,
  shopifyWriteBlock,
  shopifyWriteBlockedMessage,
} from "@/lib/billing/entitlement";
import type { Interval, PlanId } from "@/lib/billing/plans";
import { createTestDb } from "../../helpers/db";

const saved = process.env.HUI_BETA_EMAILS;
let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  process.env.HUI_BETA_EMAILS = "beta@x.com, unv@x.com";
  await db.insert(user).values([
    { id: "beta", name: "Beta", email: "beta@x.com", emailVerified: true },
    { id: "plain", name: "Plain", email: "plain@x.com", emailVerified: true },
    { id: "unv", name: "Unv", email: "unv@x.com", emailVerified: false },
  ]);
});
afterEach(() => {
  if (saved === undefined) delete process.env.HUI_BETA_EMAILS;
  else process.env.HUI_BETA_EMAILS = saved;
});

async function sub(id: string, accountId: string, status: string, plan: PlanId, updatedAt = new Date(), interval: Interval = "month") {
  await db.insert(subscriptions).values({ id, accountId, status, plan, interval, updatedAt });
}

describe("getAccountEntitlementById", () => {
  it("no subscription and non-beta is none", async () => {
    const e = await getAccountEntitlementById(db, "plain");
    expect(e).toEqual({ source: "none", plan: null, status: null, siteLimit: 0, articlesPerSite: 0, canManageBilling: false, billedBy: null });
    expect(hasPaidAccess(e)).toBe(false);
  });
  it("unknown user is none", async () => {
    expect((await getAccountEntitlementById(db, "nobody")).source).toBe("none");
  });
  it("past_due pro keeps access with 5 sites", async () => {
    await sub("s1", "plain", "past_due", "pro");
    const e = await getAccountEntitlementById(db, "plain");
    expect(e).toMatchObject({ source: "subscription", plan: "pro", status: "past_due", siteLimit: 5, articlesPerSite: 20, canManageBilling: true, billedBy: null });
    expect(hasPaidAccess(e)).toBe(true);
  });
  it("canceled starter with a beta email falls back to beta", async () => {
    await sub("s1", "beta", "canceled", "starter");
    expect(await getAccountEntitlementById(db, "beta")).toEqual({ source: "beta", plan: "agency", status: null, siteLimit: 10, articlesPerSite: 30, canManageBilling: false, billedBy: null });
  });
  it("a live subscription wins over beta", async () => {
    await sub("s1", "beta", "active", "starter");
    expect(await getAccountEntitlementById(db, "beta")).toMatchObject({ source: "subscription", plan: "starter", siteLimit: 1 });
  });
  it("active agency has no site limit", async () => {
    await sub("s1", "plain", "active", "agency");
    expect(await getAccountEntitlementById(db, "plain")).toMatchObject({ source: "subscription", plan: "agency", siteLimit: null, articlesPerSite: 30 });
  });
  it("unverified beta email is none", async () => {
    expect((await getAccountEntitlementById(db, "unv")).source).toBe("none");
  });
  it("several rows: the latest access-status row wins", async () => {
    await sub("old", "plain", "active", "starter", new Date("2026-01-01"));
    await sub("new", "plain", "trialing", "pro", new Date("2026-06-01"));
    await sub("newer-dead", "plain", "canceled", "agency", new Date("2026-12-01"));
    expect(await getAccountEntitlementById(db, "plain")).toMatchObject({ plan: "pro", status: "trialing" });
  });
  it("only non-access statuses is none", async () => {
    for (const [i, s] of ["unpaid", "incomplete", "incomplete_expired", "paused", "canceled"].entries()) await sub(`x${i}`, "plain", s, "pro");
    expect((await getAccountEntitlementById(db, "plain")).source).toBe("none");
  });
});

describe("getAccountEntitlement", () => {
  it("takes the user directly", async () => {
    expect((await getAccountEntitlement(db, { id: "beta", email: "beta@x.com", emailVerified: true })).source).toBe("beta");
    expect((await getAccountEntitlement(db, { id: "beta", email: "beta@x.com", emailVerified: false })).source).toBe("none");
  });
  it("ACCESS_STATUSES", () => {
    expect([...ACCESS_STATUSES]).toEqual(["active", "trialing", "past_due"]);
  });
});

describe("getPaidState", () => {
  const plain = { id: "plain", email: "plain@x.com", emailVerified: true };
  it("a canceled plan is inactive (Reactivate)", async () => {
    await sub("s1", "plain", "canceled", "pro");
    expect(await getPaidState(db, plain)).toEqual({ paid: false, inactive: true });
  });
  it.each(["incomplete", "incomplete_expired"])("an abandoned or processing first payment (%s) is not inactive", async (status) => {
    await sub("s1", "plain", status, "pro");
    expect(await getPaidState(db, plain)).toEqual({ paid: false, inactive: false });
    expect(await latestSubscription(db, "plain")).toBeNull();
  });
  it("an older canceled plan still counts after a newer incomplete one", async () => {
    await sub("s1", "plain", "canceled", "pro", new Date("2026-01-01"));
    await sub("s2", "plain", "incomplete_expired", "pro", new Date("2026-06-01"));
    expect(await getPaidState(db, plain)).toEqual({ paid: false, inactive: true });
  });
});

describe("one plan per account, from Shopify or Stripe", () => {
  const plain = { id: "plain", email: "plain@x.com", emailVerified: true };
  const SHOP = "hui-dev-test.myshopify.com";
  const SHOP2 = "hui-dev-test-2.myshopify.com";
  let storeSite: string;
  let wpSite: string;
  let plainSite: string;

  async function store(shopDomain: string, siteId: string, plan: PlanId | null, over: Partial<typeof shopifyInstallations.$inferInsert> = {}) {
    await db.insert(shopifyInstallations).values({
      shopDomain,
      shopName: `Shop ${shopDomain}`,
      appId: "id",
      status: "active",
      installedAt: new Date("2026-12-01T00:00:00Z"),
      billingStatus: "active",
      billingPlan: plan,
      ...over,
    });
    await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain, secretEnc: "", capabilities: [] });
  }

  beforeEach(async () => {
    const made = await db
      .insert(sites)
      .values([
        { accountId: "plain", url: "https://hui-dev-test.example/", domain: "hui-dev-test.example" },
        { accountId: "plain", url: "https://wp.example/", domain: "wp.example" },
        { accountId: "plain", url: "https://other.example/", domain: "other.example" },
      ])
      .returning();
    [storeSite, wpSite, plainSite] = made.map((s) => s.id);
    await db.insert(connections).values({ siteId: wpSite, platform: "wordpress", status: "active", secretEnc: "", capabilities: [] });
  });

  it("during a waiting downgrade the entitlement is the higher tier, billed through Shopify, and writes are allowed", async () => {
    // The store's charge is already Starter (Shopify reports an approved downgrade active at once);
    // the Pro cycle the merchant paid for runs to its end as a remainder.
    const now = new Date();
    const end = new Date(now.getTime() + 20 * 86_400_000);
    await store(SHOP, storeSite, "starter", { billingInterval: "month" });
    await db.insert(shopifyPlanRemainders).values({ accountId: "plain", shopDomain: SHOP, shopName: `Shop ${SHOP}`, plan: "pro", interval: "month", endsAt: end });
    expect(await getAccountEntitlement(db, plain, now)).toEqual({
      source: "shopify",
      plan: "pro",
      status: "active",
      siteLimit: 5,
      articlesPerSite: 20,
      canManageBilling: false,
      billedBy: { shopDomain: SHOP, shopName: `Shop ${SHOP}`, endsAt: end, removed: false },
    });
    expect(await shopifyWriteAllowed(db, storeSite)).toBe(true);
    expect(await shopifyWriteAllowed(db, wpSite)).toBe(true);
    // After the end: Starter, still billed through Shopify.
    expect(await getAccountEntitlement(db, plain, new Date(end.getTime() + 1000))).toMatchObject({ source: "shopify", plan: "starter", siteLimit: 1 });
  });

  it("a remainder alone (the store uninstalled) still allows writes to the account's other stores until it ends", async () => {
    await db.insert(shopifyPlanRemainders).values({ accountId: "plain", shopDomain: SHOP, plan: "agency", interval: "year", endsAt: new Date(Date.now() + 86_400_000) });
    await store(SHOP2, storeSite, null, { billingStatus: "none" });
    expect(await shopifyWriteAllowed(db, storeSite)).toBe(true);
    await db.update(shopifyPlanRemainders).set({ endsAt: new Date(Date.now() - 1000) });
    expect(await shopifyWriteAllowed(db, storeSite)).toBe(false);
  });

  it("after the billing store is uninstalled the account keeps Pro until the cycle end", async () => {
    const now = new Date();
    const end = new Date(now.getTime() + 20 * 86_400_000);
    await store(SHOP, storeSite, null, { status: "uninstalled", billingStatus: "none" });
    await db.update(connections).set({ status: "disconnected" }).where(eq(connections.shopDomain, SHOP));
    await db.insert(shopifyPlanRemainders).values({ accountId: "plain", shopDomain: SHOP, shopName: `Shop ${SHOP}`, plan: "pro", interval: "month", endsAt: end });
    expect(await getAccountEntitlement(db, plain, now)).toEqual({
      source: "shopify",
      plan: "pro",
      status: "active",
      siteLimit: 5,
      articlesPerSite: 20,
      canManageBilling: false,
      billedBy: { shopDomain: SHOP, shopName: `Shop ${SHOP}`, endsAt: end, removed: true },
    });
    // The store HUI was removed from is never written to, even with the plan still running.
    expect(await shopifyWriteAllowed(db, storeSite)).toBe(false);
    // The reason is the store, not the plan: the copy says to reconnect.
    expect(await shopifyWriteBlock(db, storeSite)).toBe("store_removed");
    expect(await shopifyWriteBlockedMessage(db, storeSite)).toBe("Shopify isn't connected any more. Open HUI from Apps in your Shopify admin to reconnect, then Refresh this item.");
    // A cancel without an uninstall: the store still has HUI.
    await db.update(shopifyInstallations).set({ status: "active" });
    await db.update(connections).set({ status: "active" });
    expect((await getAccountEntitlement(db, plain, now)).billedBy).toMatchObject({ endsAt: end, removed: false });
    expect(await shopifyWriteAllowed(db, storeSite)).toBe(true);
  });

  it("one second after the cycle end the account has no plan", async () => {
    const end = new Date(Date.now() + 20 * 86_400_000);
    await db.insert(shopifyPlanRemainders).values({ accountId: "plain", shopDomain: SHOP, plan: "pro", interval: "month", endsAt: end });
    expect((await getAccountEntitlement(db, plain, end)).source).toBe("none");
    expect((await getAccountEntitlement(db, plain, new Date(end.getTime() + 1000))).source).toBe("none");
    expect((await getAccountEntitlement(db, plain, new Date(end.getTime() - 1000))).plan).toBe("pro");
    // With a card subscription it falls to Stripe.
    await sub("s1", "plain", "active", "starter");
    expect(await getAccountEntitlement(db, plain, new Date(end.getTime() + 1000))).toMatchObject({ source: "subscription", plan: "starter", billedBy: null });
  });

  it("during a remainder writes to another linked store are allowed", async () => {
    await db.insert(shopifyPlanRemainders).values({ accountId: "plain", shopDomain: SHOP, plan: "pro", interval: "month", endsAt: new Date(Date.now() + 86_400_000) });
    await store(SHOP2, plainSite, null, { billingStatus: "none" });
    expect(await shopifyWriteAllowed(db, plainSite)).toBe(true);
  });

  it("a Pro plan bought in a store makes the account Pro", async () => {
    await store(SHOP, storeSite, "pro");
    const e = await getAccountEntitlement(db, plain);
    expect(e).toEqual({
      source: "shopify",
      plan: "pro",
      status: "active",
      siteLimit: 5,
      articlesPerSite: 20,
      canManageBilling: false,
      billedBy: { shopDomain: SHOP, shopName: `Shop ${SHOP}`, endsAt: null, removed: false },
    });
    expect(await getAccountEntitlementById(db, "plain")).toEqual(e);
    expect(await getPaidState(db, plain)).toEqual({ paid: true, inactive: false });
  });

  it("every site of the account has that entitlement", async () => {
    await store(SHOP, storeSite, "pro");
    const account = await getAccountEntitlement(db, plain);
    expect(await getSiteEntitlement(db, plain, storeSite)).toEqual(account);
    expect(await getSiteEntitlement(db, plain, wpSite)).toEqual(account);
    expect(await getSiteEntitlement(db, plain, plainSite)).toEqual(account);
    expect(await getSiteEntitlementById(db, "plain", wpSite)).toEqual(account);
    expect(await getPaidState(db, plain, plainSite)).toEqual({ paid: true, inactive: false });
    expect(await getPaidState(db, plain, plainSite)).toEqual(await getPaidState(db, plain));
  });

  it("Agency billed by Shopify has a site limit of 10", async () => {
    await store(SHOP, storeSite, "agency");
    expect(await getAccountEntitlement(db, plain)).toMatchObject({ source: "shopify", plan: "agency", siteLimit: 10, articlesPerSite: 30 });
  });

  it("Stripe Agency has no site limit", async () => {
    await sub("s1", "plain", "active", "agency");
    expect(await getAccountEntitlement(db, plain)).toMatchObject({ source: "subscription", plan: "agency", siteLimit: null, billedBy: null, canManageBilling: true });
  });

  it("Stripe and Shopify together give the higher tier", async () => {
    await sub("s1", "plain", "active", "pro");
    await store(SHOP, storeSite, "starter");
    expect(await getAccountEntitlement(db, plain)).toMatchObject({ source: "subscription", plan: "pro", siteLimit: 5, canManageBilling: true, billedBy: null });
    await db.update(subscriptions).set({ plan: "starter" });
    await db.update(shopifyInstallations).set({ billingPlan: "pro" });
    expect(await getAccountEntitlement(db, plain)).toMatchObject({ source: "shopify", plan: "pro", siteLimit: 5, canManageBilling: false, billedBy: { shopDomain: SHOP } });
  });

  it("equal tiers are billed by Shopify", async () => {
    await sub("s1", "plain", "active", "pro");
    await store(SHOP, storeSite, "pro");
    expect(await getAccountEntitlement(db, plain)).toMatchObject({ source: "shopify", plan: "pro", billedBy: { shopDomain: SHOP } });
  });

  it("equal tiers: billed by Shopify with the Stripe site limit while Stripe lives", async () => {
    await sub("s1", "plain", "active", "agency");
    await store(SHOP, storeSite, "agency");
    expect(await getAccountEntitlement(db, plain)).toMatchObject({
      source: "shopify",
      plan: "agency",
      siteLimit: null,
      articlesPerSite: 30,
      canManageBilling: false,
      billedBy: { shopDomain: SHOP },
    });
    expect(await shopifyWriteAllowed(db, storeSite)).toBe(true);
  });

  it("after the Stripe subscription ends the limit is 10", async () => {
    await sub("s1", "plain", "active", "agency");
    await store(SHOP, storeSite, "agency");
    await db.update(subscriptions).set({ status: "canceled" });
    expect(await getAccountEntitlement(db, plain)).toMatchObject({ source: "shopify", plan: "agency", siteLimit: 10 });
  });

  it("Shopify Agency over Stripe Pro has a limit of 10", async () => {
    await sub("s1", "plain", "active", "pro");
    await store(SHOP, storeSite, "agency");
    expect(await getAccountEntitlement(db, plain)).toMatchObject({ source: "shopify", plan: "agency", siteLimit: 10, billedBy: { shopDomain: SHOP } });
  });

  it("a store's plan wins over the beta list", async () => {
    await db.insert(sites).values({ accountId: "beta", url: "https://b.example/", domain: "b.example" });
    const [betaSite] = await db.select({ id: sites.id }).from(sites).where(eq(sites.accountId, "beta"));
    await store(SHOP, betaSite.id, "starter");
    expect(await getAccountEntitlementById(db, "beta")).toMatchObject({ source: "shopify", plan: "starter", siteLimit: 1 });
  });

  it("shopifyWriteAllowed is false for a Stripe-only account, true once a linked store pays, true for a beta account", async () => {
    await store(SHOP, storeSite, "starter", { billingStatus: "none", billingPlan: null });
    await sub("s1", "plain", "active", "agency");
    expect(await shopifyWriteAllowed(db, storeSite)).toBe(false);
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "starter" });
    expect(await shopifyWriteAllowed(db, storeSite)).toBe(true);
    // An uninstalled store's plan pays for nothing, whatever its billing status says.
    await db.update(shopifyInstallations).set({ status: "uninstalled" });
    expect(await shopifyWriteAllowed(db, storeSite)).toBe(false);

    const [betaSite] = await db.insert(sites).values({ accountId: "beta", url: "https://b.example/", domain: "b.example" }).returning();
    await db.update(connections).set({ siteId: betaSite.id }).where(eq(connections.shopDomain, SHOP));
    expect(await shopifyWriteAllowed(db, betaSite.id)).toBe(true);
    // An unverified beta address is not on the list.
    const [unvSite] = await db.insert(sites).values({ accountId: "unv", url: "https://u.example/", domain: "u.example" }).returning();
    await db.update(connections).set({ siteId: unvSite.id }).where(eq(connections.shopDomain, SHOP));
    expect(await shopifyWriteAllowed(db, unvSite.id)).toBe(false);
    expect(await shopifyWriteAllowed(db, "not-a-uuid")).toBe(false);
  });

  it("shopifyWriteAllowed is true for a second store covered by the first store's plan", async () => {
    await store(SHOP, storeSite, "pro");
    await store(SHOP2, plainSite, null, { billingStatus: "none", billingPlan: null });
    expect(await shopifyWriteAllowed(db, plainSite)).toBe(true);
  });

  it("losing the store's plan leaves the account with none", async () => {
    await store(SHOP, storeSite, "pro");
    await db.update(shopifyInstallations).set({ billingStatus: "none", billingPlan: null });
    expect(await getAccountEntitlement(db, plain)).toMatchObject({ source: "none", billedBy: null });
    expect(await getSiteEntitlement(db, plain, storeSite)).toMatchObject({ source: "none" });
    expect(await getPaidState(db, plain)).toEqual({ paid: false, inactive: false });
    expect(await getPaidState(db, plain, storeSite)).toEqual({ paid: false, inactive: false });
    // An unlinked store pays for nothing either.
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "pro" });
    await db.update(connections).set({ status: "disconnected" }).where(eq(connections.shopDomain, SHOP));
    expect((await getAccountEntitlement(db, plain)).source).toBe("none");
  });

  it("a Stripe plan stays once the store's plan ends", async () => {
    await sub("s1", "plain", "active", "starter");
    await store(SHOP, storeSite, "pro");
    await db.update(shopifyInstallations).set({ billingStatus: "none", billingPlan: null });
    expect(await getSiteEntitlement(db, plain, storeSite)).toMatchObject({ source: "subscription", plan: "starter" });
  });
});

describe("aiKeyAllowed", () => {
  const plain = { id: "plain", email: "plain@x.com", emailVerified: true };
  it("follows the account's paid access", async () => {
    expect(await aiKeyAllowed(db, plain)).toBe(false);
    const [s] = await db.insert(sites).values({ accountId: "plain", url: "https://s.example/", domain: "s.example" }).returning();
    await db.insert(shopifyInstallations).values({ shopDomain: "hui-dev-test.myshopify.com", appId: "id", status: "active", installedAt: new Date(), billingStatus: "active", billingPlan: "starter" });
    await db.insert(connections).values({ siteId: s.id, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    expect(await aiKeyAllowed(db, plain)).toBe(true);
  });
});
