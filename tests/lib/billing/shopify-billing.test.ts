import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  afterShopifyLinkChange,
  fetchActiveSubscription,
  planSelectionUrl,
  refreshShopifyBilling,
  refreshStaleShopifyBilling,
  shopifyPartner,
  SHOPIFY_BILLING_MIN_GAP_MS,
  SHOPIFY_BILLING_STALE_MS,
} from "@/lib/billing/shopify-billing";
import type { Db } from "@/lib/db/client";
import { connections, runs, shopifyInstallations, shopifyPlanRemainders, sites, subscriptions, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";
import { fakeShopify, type FakeShopify } from "../../helpers/fake-shopify";

const SHOP = "hui-dev-test.myshopify.com";
const NOW = new Date("2026-12-16T12:00:00Z");
let db: Db;
let fake: FakeShopify;
let siteId: string;

async function installation(shop: string, over: Partial<typeof shopifyInstallations.$inferInsert> = {}) {
  await db.insert(shopifyInstallations).values({
    shopDomain: shop,
    shopGid: "gid://shopify/Shop/1",
    appId: "fake-client-id",
    status: "active",
    installedAt: new Date("2026-12-01T00:00:00Z"),
    ...over,
  });
}

const stored = async (shop = SHOP) => (await db.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, shop)))[0];

beforeEach(async () => {
  vi.stubEnv("SHOPIFY_PARTNER_ORG_ID", "1234567");
  vi.stubEnv("SHOPIFY_PARTNER_APP_ID", "7654321");
  vi.stubEnv("SHOPIFY_APP_HANDLE", "hui-seo");
  vi.stubEnv("SHOPIFY_PARTNER_API_TOKEN", "prtapi_fake_partner_token");
  db = await createTestDb();
  fake = fakeShopify();
  await db.insert(user).values({ id: "acct", name: "A", email: "a@x.com", emailVerified: true });
  const [site] = await db.insert(sites).values({ accountId: "acct", url: "https://hui-dev-test.example/", domain: "hui-dev-test.example" }).returning();
  siteId = site.id;
  await installation(SHOP);
  await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("refreshShopifyBilling", () => {
  it("an active subscription is stored with its plan handle", async () => {
    fake.setSubscription({ handle: "hui-starter" });
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW })).toBe("active");
    expect(await stored()).toMatchObject({ billingStatus: "active", billingPlan: "hui-starter", billingCheckedAt: NOW });
    const [call] = fake.partnerCalls();
    expect(call.url).toBe("https://partners.shopify.com/1234567/api/2026-10/graphql.json");
    expect(call.token).toBe("prtapi_fake_partner_token");
    expect(call.variables).toEqual({ appId: "gid://shopify/App/7654321", shopId: "gid://shopify/Shop/1" });
  });

  it("no subscription is stored as none", async () => {
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "hui-starter" });
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW })).toBe("none");
    expect(await stored()).toMatchObject({ billingStatus: "none", billingPlan: null, billingCheckedAt: NOW });
  });

  it("a Partner API failure keeps the last known answer", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const earlier = new Date(NOW.getTime() - 60 * 60_000);
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "hui-starter", billingCheckedAt: earlier });
    fake.store.partner.statuses.push(503);
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW })).toBe("unknown");
    expect(await stored()).toMatchObject({ billingStatus: "active", billingPlan: "hui-starter", billingCheckedAt: earlier });

    await db.update(shopifyInstallations).set({ billingStatus: "none", billingPlan: null });
    fake.setSubscription({ handle: "hui-starter" });
    fake.store.partner.errors.push([{ message: "Internal error" }]);
    // Past the gap the failed attempt claimed.
    const next = new Date(NOW.getTime() + SHOPIFY_BILLING_MIN_GAP_MS);
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: next })).toBe("unknown");
    expect(await stored()).toMatchObject({ billingStatus: "none", billingPlan: null, billingCheckedAt: earlier });

    // Logged by error name and shop only.
    for (const [line] of error.mock.calls) {
      expect(String(line)).not.toContain("prtapi_");
      expect(String(line)).toContain(SHOP);
    }
  });

  it("a second check within the gap makes no request", async () => {
    fake.setSubscription({ handle: "hui-starter" });
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW })).toBe("active");
    fake.setSubscription(null);
    const soon = new Date(NOW.getTime() + SHOPIFY_BILLING_MIN_GAP_MS - 1000);
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: soon, maxAgeMs: 0 })).toBe("active");
    expect(fake.partnerCalls()).toHaveLength(1);
    // Past the gap it asks again.
    const later = new Date(NOW.getTime() + SHOPIFY_BILLING_MIN_GAP_MS + 1000);
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: later, maxAgeMs: 0 })).toBe("none");
    expect(fake.partnerCalls()).toHaveLength(2);
  });

  it("two concurrent refreshes make one Partner request", async () => {
    fake.setSubscription({ handle: "hui-starter" });
    const results = await Promise.all([
      refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW, maxAgeMs: 0 }),
      refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW, maxAgeMs: 0 }),
    ]);
    expect(fake.partnerCalls()).toHaveLength(1);
    expect(results).toContain("active");
    expect(await stored()).toMatchObject({ billingStatus: "active", billingAttemptedAt: NOW });
  });

  it("a failed check followed by an immediate repeat makes one Partner request", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fake.setSubscription({ handle: "hui-starter" });
    fake.store.partner.statuses.push(503);
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW, maxAgeMs: 0 })).toBe("unknown");
    // The stored answer stands; no second request while the Partner API is failing.
    const soon = new Date(NOW.getTime() + 1000);
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: soon, maxAgeMs: 0 })).toBe("none");
    expect(fake.partnerCalls()).toHaveLength(1);
    expect(await stored()).toMatchObject({ billingStatus: "none", billingCheckedAt: null, billingAttemptedAt: NOW });
  });

  it("a check after the gap is allowed again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fake.setSubscription({ handle: "hui-starter" });
    fake.store.partner.statuses.push(503);
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW, maxAgeMs: 0 })).toBe("unknown");
    const later = new Date(NOW.getTime() + SHOPIFY_BILLING_MIN_GAP_MS);
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: later, maxAgeMs: 0 })).toBe("active");
    expect(fake.partnerCalls()).toHaveLength(2);
  });

  it("a failed check is retried after 30 s, not 6 h", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fake.setSubscription({ handle: "hui-starter" });
    fake.store.partner.statuses.push(503);
    // A caller with a 6-hour maxAge: the failure stores no answer, so it may ask again after the min gap.
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW, maxAgeMs: SHOPIFY_BILLING_STALE_MS })).toBe("unknown");
    const tooSoon = new Date(NOW.getTime() + SHOPIFY_BILLING_MIN_GAP_MS - 1000);
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: tooSoon, maxAgeMs: SHOPIFY_BILLING_STALE_MS })).toBe("none");
    expect(fake.partnerCalls()).toHaveLength(1);
    const retry = new Date(NOW.getTime() + SHOPIFY_BILLING_MIN_GAP_MS);
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: retry, maxAgeMs: SHOPIFY_BILLING_STALE_MS })).toBe("active");
    expect(fake.partnerCalls()).toHaveLength(2);
    // The caller's maxAge still governs a stored answer: fresh enough, no request.
    const hourLater = new Date(retry.getTime() + 60 * 60_000);
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: hourLater, maxAgeMs: SHOPIFY_BILLING_STALE_MS })).toBe("active");
    expect(fake.partnerCalls()).toHaveLength(2);
  });

  it("a store in error whose plan ended is stored as none", async () => {
    // A rejected token put the installation in error; the Partner API needs no store token.
    const earlier = new Date(NOW.getTime() - 7 * 60 * 60_000);
    await db.update(shopifyInstallations).set({ status: "error", billingStatus: "active", billingPlan: "hui-starter", billingCheckedAt: earlier });
    fake.setSubscription(null);
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW })).toBe("none");
    expect(await stored()).toMatchObject({ status: "error", billingStatus: "none", billingPlan: null, billingCheckedAt: NOW });
    // The daily sweep includes it too.
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "hui-starter", billingCheckedAt: earlier, billingAttemptedAt: null });
    expect(await refreshStaleShopifyBilling(db, NOW, fake.fetch)).toEqual({ checked: 1, failed: 0 });
    expect(await stored()).toMatchObject({ status: "error", billingStatus: "none" });
  });

  it("is unknown with nothing written when the store isn't installed or the Partner API isn't configured", async () => {
    vi.stubEnv("SHOPIFY_PARTNER_API_TOKEN", "");
    expect(shopifyPartner()).toBeNull();
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW })).toBe("unknown");
    vi.stubEnv("SHOPIFY_PARTNER_API_TOKEN", "prtapi_fake_partner_token");
    await db.update(shopifyInstallations).set({ status: "uninstalled" });
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW })).toBe("unknown");
    expect(await refreshShopifyBilling(db, "other-store.myshopify.com", { fetch: fake.fetch, now: NOW })).toBe("unknown");
    expect(fake.partnerCalls()).toHaveLength(0);
    expect((await stored()).billingCheckedAt).toBeNull();
  });

  it("a store's first active plan starts its site's first audit", async () => {
    fake.setSubscription({ handle: "hui-starter" });
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW })).toBe("active");
    const made = await db.select().from(runs).where(eq(runs.siteId, siteId));
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ type: "audit", mode: "beta", status: "queued" });
  });

  it("a later refresh does not start another", async () => {
    fake.setSubscription({ handle: "hui-starter" });
    await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW });
    // Lapses, then comes back: the site already had its first audit.
    fake.setSubscription(null);
    await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: new Date(NOW.getTime() + 60 * 60_000) });
    fake.setSubscription({ handle: "hui-starter" });
    await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: new Date(NOW.getTime() + 2 * 60 * 60_000) });
    expect(await db.select().from(runs).where(eq(runs.siteId, siteId))).toHaveLength(1);
  });

  it("a store uninstalled while the Partner API answered gets nothing written and no follow-up", async () => {
    fake.setSubscription({ handle: "hui-starter" });
    // The uninstall commits between the request and the answer's write.
    const racing: typeof fake.fetch = async (url, init) => {
      await db.update(shopifyInstallations).set({ status: "uninstalled" }).where(eq(shopifyInstallations.shopDomain, SHOP));
      return fake.fetch(url, init);
    };
    await refreshShopifyBilling(db, SHOP, { fetch: racing, now: NOW });
    expect(await stored()).toMatchObject({ status: "uninstalled", billingStatus: "none", billingCheckedAt: null });
    expect(await db.select().from(runs).where(eq(runs.siteId, siteId))).toHaveLength(0);
  });

  it("a plan that ends re-applies the account's site limit, and the linked store's site stays outside the Stripe count", async () => {
    // A Stripe Starter account (one site) with the linked store's site plus one more site.
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "starter", interval: "month" });
    const [other] = await db.insert(sites).values({ accountId: "acct", url: "https://other.example/", domain: "other.example" }).returning();
    const [third] = await db.insert(sites).values({ accountId: "acct", url: "https://third.example/", domain: "third.example", createdAt: new Date(Date.now() + 60_000) }).returning();
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingCheckedAt: new Date(NOW.getTime() - 60 * 60_000) });
    fake.setSubscription(null);
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW })).toBe("none");
    // Two unlinked sites on a one-site plan: the newer one is paused; the store's site never is.
    const paused = (await db.select({ id: sites.id, pausedAt: sites.pausedAt }).from(sites)).filter((r) => r.pausedAt !== null).map((r) => r.id);
    expect(paused).toEqual([third.id]);
    expect(paused).not.toContain(other.id);
    expect(paused).not.toContain(siteId);
  });

  it("when the plan becomes active every never-audited site of the account gets its first audit once", async () => {
    const [wp] = await db.insert(sites).values({ accountId: "acct", url: "https://wp.example/", domain: "wp.example" }).returning();
    const [audited] = await db.insert(sites).values({ accountId: "acct", url: "https://audited.example/", domain: "audited.example" }).returning();
    await db.insert(runs).values({ siteId: audited.id, type: "audit", mode: "beta", status: "succeeded", tokenBudget: 1 });
    // Another account's site is never touched.
    await db.insert(user).values({ id: "other", name: "O", email: "o@x.com", emailVerified: true });
    const [foreign] = await db.insert(sites).values({ accountId: "other", url: "https://foreign.example/", domain: "foreign.example" }).returning();

    fake.setSubscription({ handle: "pro" });
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW })).toBe("active");
    const count = async (id: string) => (await db.select().from(runs).where(eq(runs.siteId, id))).length;
    expect(await count(siteId)).toBe(1);
    expect(await count(wp.id)).toBe(1);
    expect(await count(audited.id)).toBe(1);
    expect(await count(foreign.id)).toBe(0);

    // A tier change later starts nothing more.
    fake.setSubscription({ handle: "agency" });
    await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: new Date(NOW.getTime() + 60 * 60_000) });
    expect(await count(siteId)).toBe(1);
    expect(await count(wp.id)).toBe(1);
  });

  it("a second store linked to an already-paying account starts its site's first audit", async () => {
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "pro" });
    const SHOP2 = "hui-dev-test-2.myshopify.com";
    await installation(SHOP2);
    const [second] = await db.insert(sites).values({ accountId: "acct", url: "https://second.example/", domain: "second.example" }).returning();
    await db.insert(connections).values({ siteId: second.id, platform: "shopify", status: "active", shopDomain: SHOP2, secretEnc: "", capabilities: [] });
    await afterShopifyLinkChange(db, second.id, { now: NOW });
    expect(await db.select().from(runs).where(eq(runs.siteId, second.id))).toHaveLength(1);
    // The account's other never-audited site gets its first audit too.
    expect(await db.select().from(runs).where(eq(runs.siteId, siteId))).toHaveLength(1);
  });

  it("linking a store with no plan to an account without one starts nothing", async () => {
    await afterShopifyLinkChange(db, siteId, { now: NOW });
    expect(await db.select().from(runs)).toHaveLength(0);
  });

  it("hands the first audit off when a starter is given", async () => {
    fake.setSubscription({ handle: "hui-starter" });
    const enqueue = vi.fn(async () => undefined);
    await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW, startAudit: { dailyTokenCap: 10_000_000, enqueue } });
    const [run] = await db.select().from(runs).where(eq(runs.siteId, siteId));
    expect(enqueue).toHaveBeenCalledWith(run.id);
    expect(run.spendReserved).toBe(true);
  });
});

describe("the plan's interval, scheduled cancellation and cycle end", () => {
  const pausedIds = async () => (await db.select({ id: sites.id, pausedAt: sites.pausedAt }).from(sites)).filter((r) => r.pausedAt !== null).map((r) => r.id);

  it("stores the interval, the scheduled cancellation and the cycle end", async () => {
    fake.setSubscription({ handle: "pro", billingPeriod: "ANNUAL", cancelAtEndOfCycle: true, cycleEnd: "2027-12-01T00:00:00Z" });
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW })).toBe("active");
    expect(await stored()).toMatchObject({
      billingStatus: "active",
      billingPlan: "pro",
      billingInterval: "year",
      billingCancelAtPeriodEnd: true,
      billingPeriodEnd: new Date("2027-12-01T00:00:00Z"),
    });
  });

  it("a reply without a billing cycle stores a null cycle end and the plan still counts as active", async () => {
    fake.setSubscription({ handle: "pro", cycleEnd: null });
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW })).toBe("active");
    expect(await stored()).toMatchObject({ billingStatus: "active", billingInterval: "month", billingPeriodEnd: null });
  });

  it("an unknown billing period is stored as null and the plan still counts as active", async () => {
    fake.setSubscription({ handle: "pro", billingPeriod: "EVERY_90_DAYS" });
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW })).toBe("active");
    expect(await stored()).toMatchObject({ billingStatus: "active", billingPlan: "pro", billingInterval: null });
  });

  it("none clears the interval, the cancellation flag and the cycle end", async () => {
    await db.update(shopifyInstallations).set({
      billingStatus: "active",
      billingPlan: "pro",
      billingInterval: "year",
      billingCancelAtPeriodEnd: true,
      billingPeriodEnd: new Date("2027-12-01T00:00:00Z"),
      billingCheckedAt: new Date(NOW.getTime() - 60 * 60_000),
    });
    fake.setSubscription(null);
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW })).toBe("none");
    expect(await stored()).toMatchObject({ billingStatus: "none", billingPlan: null, billingInterval: null, billingCancelAtPeriodEnd: false, billingPeriodEnd: null });
  });

  it("one remainder per account and store", async () => {
    const row = { accountId: "acct", shopDomain: SHOP, shopName: "Hui Dev Test", plan: "pro" as const, interval: "year" as const, endsAt: new Date("2027-12-01T00:00:00Z") };
    await db.insert(shopifyPlanRemainders).values(row);
    await expect(db.insert(shopifyPlanRemainders).values(row)).rejects.toMatchObject({ cause: { message: expect.stringContaining("shopify_plan_remainders_account_shop_uq") } });
    // Another store of the same account is its own remainder.
    await db.insert(shopifyPlanRemainders).values({ ...row, shopDomain: "hui-dev-test-2.myshopify.com" });
    expect(await db.select().from(shopifyPlanRemainders)).toHaveLength(2);
  });

  it("a handle change with the same status runs the site-limit follow-up", async () => {
    // A Stripe Starter account (one counted site) with two unlinked sites, neither paused yet.
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "starter", interval: "month" });
    await db.insert(sites).values({ accountId: "acct", url: "https://other.example/", domain: "other.example" });
    const [newer] = await db.insert(sites).values({ accountId: "acct", url: "https://newer.example/", domain: "newer.example", createdAt: new Date(Date.now() + 60_000) }).returning();
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "pro", billingCheckedAt: new Date(NOW.getTime() - 60 * 60_000) });
    fake.setSubscription({ handle: "starter" });
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW })).toBe("active");
    expect(await stored()).toMatchObject({ billingStatus: "active", billingPlan: "starter" });
    expect(await pausedIds()).toEqual([newer.id]);
  });

  // Enabled in Task 5: until then a Shopify-linked site is outside every count and the store's tier
  // is not the account's plan, so a Shopify-only account has no site limit to re-apply.
  // Enabled in Task 5. Until then a Shopify-linked site is outside every count and the store's tier
  // is not the account's plan, so a Shopify-only account has no limit to re-apply. The case: no
  // Stripe plan, three sites (the store's the oldest), stored `pro`, reply `starter` → stored
  // `starter` and the two newest sites paused, the store's site never.
  it.todo("a handle change with the same status re-applies the site limit");

  it("an interval change alone does not touch sites", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "starter", interval: "month" });
    await db.insert(sites).values({ accountId: "acct", url: "https://other.example/", domain: "other.example" });
    await db.insert(sites).values({ accountId: "acct", url: "https://newer.example/", domain: "newer.example", createdAt: new Date(Date.now() + 60_000) });
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "pro", billingInterval: "month", billingCheckedAt: new Date(NOW.getTime() - 60 * 60_000) });
    fake.setSubscription({ handle: "pro", billingPeriod: "ANNUAL", cancelAtEndOfCycle: true });
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW })).toBe("active");
    expect(await stored()).toMatchObject({ billingPlan: "pro", billingInterval: "year", billingCancelAtPeriodEnd: true, billingCheckedAt: NOW });
    expect(await pausedIds()).toEqual([]);
    expect(await db.select().from(runs).where(eq(runs.siteId, siteId))).toHaveLength(0);
  });

  it("an unrecognised handle is logged with the shop only", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    fake.setSubscription({ handle: "mystery-tier" });
    expect(await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: NOW })).toBe("active");
    // Stored as it came; counted as Starter.
    expect(await stored()).toMatchObject({ billingStatus: "active", billingPlan: "mystery-tier" });
    const lines = [...warn.mock.calls, ...error.mock.calls].map((args) => args.map(String).join(" "));
    const notice = lines.filter((l) => l.includes("shopify plan handle not recognised"));
    expect(notice).toEqual([`shopify plan handle not recognised ${SHOP}`]);
    for (const l of lines) expect(l).not.toContain("mystery-tier");

    // A known handle logs nothing.
    warn.mockClear();
    error.mockClear();
    fake.setSubscription({ handle: "agency" });
    await refreshShopifyBilling(db, SHOP, { fetch: fake.fetch, now: new Date(NOW.getTime() + 60 * 60_000) });
    expect([...warn.mock.calls, ...error.mock.calls].filter((args) => String(args[0]).includes("not recognised"))).toEqual([]);
  });
});

describe("planSelectionUrl", () => {
  it("the plan page URL uses the store handle and the app handle", () => {
    expect(planSelectionUrl(SHOP, "hui-seo")).toBe("https://admin.shopify.com/store/hui-dev-test/charges/hui-seo/pricing_plans");
  });
});

describe("fetchActiveSubscription", () => {
  const cfg = () => shopifyPartner()!;

  it("reads the plan, trial end and cancel flag", async () => {
    fake.setSubscription({ handle: "hui-starter", trialEndsAt: "2026-12-30T00:00:00Z", cancelAtEndOfCycle: true });
    expect(await fetchActiveSubscription("gid://shopify/Shop/1", cfg(), fake.fetch)).toEqual({
      planHandle: "hui-starter",
      trialEndsAt: new Date("2026-12-30T00:00:00Z"),
      cancelAtEndOfCycle: true,
      interval: "month",
      periodEnd: null,
    });
    expect(await fetchActiveSubscription("gid://shopify/Shop/2", cfg(), fake.fetch)).toBeNull();
    const [call] = fake.partnerCalls();
    expect(call.document).toContain("billingPeriod");
    expect(call.document).toContain("currentBillingCycle { endTime }");
  });

  it("no token in a thrown message", async () => {
    const token = "prtapi_fake_partner_token";
    const messages: string[] = [];
    const attempt = async (f: typeof fake.fetch) => {
      try {
        await fetchActiveSubscription("gid://shopify/Shop/1", cfg(), f);
        throw new Error("expected a throw");
      } catch (err) {
        messages.push(err instanceof Error ? `${err.name} ${err.message} ${String(err.cause ?? "")}` : String(err));
      }
    };
    fake.store.partner.errors.push([{ message: `Token ${token} is not allowed` }]);
    await attempt(fake.fetch);
    await attempt(async () => {
      throw new Error(`connect failed for ${token}`);
    });
    await attempt(async () => new Response(`denied ${token}`, { status: 401 }));
    vi.stubEnv("SHOPIFY_PARTNER_API_TOKEN", "wrong-token");
    await attempt(fake.fetch);
    expect(messages).toHaveLength(4);
    for (const m of messages) expect(m).not.toContain(token);
  });

  it("an error is never read as no subscription", async () => {
    await expect(fetchActiveSubscription("gid://shopify/Shop/1", cfg(), async () => new Response("{}", { status: 200 }))).rejects.toThrow();
    await expect(fetchActiveSubscription("gid://shopify/Shop/1", cfg(), async () => new Response("not json", { status: 200 }))).rejects.toThrow();
    await expect(fetchActiveSubscription("not-a-gid", cfg(), fake.fetch)).rejects.toThrow();
  });
});

describe("refreshStaleShopifyBilling", () => {
  it("the stale sweep checks only installations older than six hours", async () => {
    await db.update(shopifyInstallations).set({ billingCheckedAt: new Date(NOW.getTime() - 7 * 60 * 60_000) });
    await installation("fresh-store.myshopify.com", { shopGid: "gid://shopify/Shop/2", billingCheckedAt: new Date(NOW.getTime() - 60 * 60_000) });
    await installation("never-store.myshopify.com", { shopGid: "gid://shopify/Shop/3" });
    await installation("gone-store.myshopify.com", { shopGid: "gid://shopify/Shop/4", status: "uninstalled" });
    fake.setSubscription({ handle: "hui-starter" }, "gid://shopify/Shop/3");
    expect(await refreshStaleShopifyBilling(db, NOW, fake.fetch)).toEqual({ checked: 2, failed: 0 });
    expect(fake.partnerCalls().map((c) => c.variables?.shopId).sort()).toEqual(["gid://shopify/Shop/1", "gid://shopify/Shop/3"]);
    expect((await stored("never-store.myshopify.com")).billingStatus).toBe("active");
    expect((await stored("fresh-store.myshopify.com")).billingCheckedAt).toEqual(new Date(NOW.getTime() - 60 * 60_000));
  });

  it("the sweep asks a failing store once per run, and skips one attempted within the min gap", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fake.store.partner.statuses.push(500);
    expect(await refreshStaleShopifyBilling(db, NOW, fake.fetch)).toEqual({ checked: 0, failed: 1 });
    expect(fake.partnerCalls()).toHaveLength(1);
    // Attempted within the min gap (another caller, or a run started a moment later): skipped.
    expect(await refreshStaleShopifyBilling(db, new Date(NOW.getTime() + SHOPIFY_BILLING_MIN_GAP_MS - 1000), fake.fetch)).toEqual({ checked: 0, failed: 0 });
    expect(fake.partnerCalls()).toHaveLength(1);
    // The next run (the sweep is daily) asks again: a failure stores no answer, so it is still stale.
    fake.setSubscription({ handle: "hui-starter" });
    expect(await refreshStaleShopifyBilling(db, new Date(NOW.getTime() + 60 * 60_000), fake.fetch)).toEqual({ checked: 1, failed: 0 });
    expect(fake.partnerCalls()).toHaveLength(2);
  });

  it("the least recently attempted stores go first, so failing stores can't starve the rest", async () => {
    // Shop 1 failed in the last run (attempted then, still never answered); shop 3 was not reached.
    await db.update(shopifyInstallations).set({ billingAttemptedAt: new Date(NOW.getTime() - 60 * 60_000) });
    await installation("waiting-store.myshopify.com", { shopGid: "gid://shopify/Shop/3", billingCheckedAt: new Date(NOW.getTime() - 30 * 60 * 60_000), billingAttemptedAt: new Date(NOW.getTime() - 30 * 60 * 60_000) });
    await refreshStaleShopifyBilling(db, NOW, fake.fetch);
    expect(fake.partnerCalls().map((c) => c.variables?.shopId)).toEqual(["gid://shopify/Shop/3", "gid://shopify/Shop/1"]);
  });

  it("stops starting checks once its time budget is spent", async () => {
    await installation("second-store.myshopify.com", { shopGid: "gid://shopify/Shop/2" });
    await installation("third-store.myshopify.com", { shopGid: "gid://shopify/Shop/3" });
    // Each check takes two minutes of wall time; the budget is five.
    let t = 0;
    const clock = () => {
      const now = t;
      t += 2 * 60_000;
      return now;
    };
    const result = await refreshStaleShopifyBilling(db, NOW, fake.fetch, { budgetMs: 5 * 60_000, clock });
    expect(fake.partnerCalls()).toHaveLength(2);
    expect(result).toEqual({ checked: 2, failed: 0 });
  });

  it("counts a failed check and goes on", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await installation("never-store.myshopify.com", { shopGid: "gid://shopify/Shop/3" });
    fake.store.partner.statuses.push(500);
    expect(await refreshStaleShopifyBilling(db, NOW, fake.fetch)).toEqual({ checked: 1, failed: 1 });
  });
});
