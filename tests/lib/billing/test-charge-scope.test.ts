/** Ruling R22: a development store's test charge covers that store's own site only. */
import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getActiveKey, loadProviderConfig } from "@/lib/ai/credentials";
import {
  getAccountEntitlementById,
  getPaidState,
  getSiteEntitlementById,
  shopifyWriteBlock,
} from "@/lib/billing/entitlement";
import type { Email } from "@/lib/billing/notify";
import { planRoute } from "@/lib/billing/plan-route";
import { shopifyChargeFor, type Interval, type PlanId } from "@/lib/billing/plans";
import { accountShopifyPaidSql, getShopifyAccountPlan, shopifyTestStores } from "@/lib/billing/shopify-account-plan";
import { refreshShopifyBilling } from "@/lib/billing/shopify-billing";
import { createShopifyCharge, ShopifyChargeError } from "@/lib/billing/shopify-charge";
import { enforceSiteLimit } from "@/lib/billing/site-limit";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import { encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import { addSite } from "@/lib/dashboard/add-site";
import { isSiteEntitled } from "@/lib/daily/entitlement";
import type { Db } from "@/lib/db/client";
import { connections, runs, shopifyCreatedCharges, shopifyInstallations, shopifyPlanRemainders, sites, subscriptions, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";
import { fakeShopify, type FakeShopify } from "../../helpers/fake-shopify";

const DEV = "hui-dev-test.myshopify.com";
const DEV_B = "hui-dev-test-b.myshopify.com";
const REAL = "real-store.myshopify.com";
const NOW = new Date("2026-12-16T12:00:00Z");
const DAY = 86_400_000;
const FAR = new Date("2099-01-01T00:00:00Z");
const acct = { id: "acct", email: "a@x.com", emailVerified: true };

let db: Db;
let fakes: Map<string, FakeShopify>;
let fetch: FetchLike;
let sent: Email[];
let n: number;

beforeEach(async () => {
  vi.unstubAllEnvs();
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("HUI_FREE_PROVIDER", "google");
  vi.stubEnv("HUI_FREE_MODEL", "gemini-free");
  vi.stubEnv("HUI_FREE_API_KEY", "AIza-house-key");
  vi.stubEnv("HUI_BETA_EMAILS", "");
  db = await createTestDb();
  fakes = new Map();
  sent = [];
  n = 0;
  fetch = (url, init) => fakes.get(new URL(url).host)!.fetch(url, init);
  await db.insert(user).values({ ...acct, name: "A" });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** A site, each one created a day after the last. */
async function site(domain: string): Promise<string> {
  const [row] = await db.insert(sites).values({ accountId: "acct", url: `https://${domain}/`, domain, dailyEnabled: true, createdAt: new Date(Date.UTC(2026, 0, ++n)) }).returning();
  return row.id;
}

/** A store linked to its own new site; `dev` is what Shopify says about it. */
async function store(shopDomain: string, dev: boolean, over: Partial<typeof shopifyInstallations.$inferInsert> = {}): Promise<string> {
  const fake = fakeShopify({ shop: shopDomain });
  fake.store.billing.partnerDevelopment = dev;
  fakes.set(shopDomain, fake);
  vi.stubEnv("SHOPIFY_CLIENT_ID", fake.store.clientId);
  vi.stubEnv("SHOPIFY_CLIENT_SECRET", fake.store.clientSecret);
  await db.insert(shopifyInstallations).values({
    shopDomain,
    appId: fake.store.clientId,
    scopes: fake.store.scope,
    status: "active",
    installedAt: new Date("2026-12-01T00:00:00Z"),
    accessEnc: encryptSecret(fake.store.accessToken, SECRET_CONTEXT.shopifyAccessToken(shopDomain)),
    refreshEnc: encryptSecret(fake.store.refreshToken, SECRET_CONTEXT.shopifyRefreshToken(shopDomain)),
    tokenExpiresAt: new Date(NOW.getTime() + 300 * DAY),
    refreshExpiresAt: new Date(NOW.getTime() + 400 * DAY),
    ...over,
  });
  const id = await site(shopDomain.replace(".myshopify.com", ".example"));
  await db.insert(connections).values({ siteId: id, platform: "shopify", status: "active", shopDomain, secretEnc: "", capabilities: [] });
  return id;
}

/** A stored active charge. */
const paying = (plan: PlanId, test: boolean): Partial<typeof shopifyInstallations.$inferInsert> => ({
  billingStatus: "active",
  billingPlan: plan,
  billingInterval: "month",
  billingPeriodEnd: new Date(NOW.getTime() + 20 * DAY),
  billingSubscriptionId: `gid://shopify/AppSubscription/${test ? 1 : 2}`,
  billingTest: test,
});
const stripe = (plan: PlanId) => db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan, interval: "month" });
const remainder = (plan: PlanId, shopDomain: string | null = null) => db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain, plan, interval: "month", endsAt: FAR });
const active = async () => (await db.select().from(sites)).filter((s) => s.pausedAt === null).map((s) => s.id).sort();
const stored = async (shop: string) => (await db.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, shop)))[0];
const charge = (shop: string, plan: PlanId, interval: Interval, test: boolean) => {
  const c = shopifyChargeFor(plan, interval);
  return fakes.get(shop)!.addAppSubscription({ name: c.name, amount: c.amount, interval: c.interval, test, currentPeriodEnd: new Date(NOW.getTime() + 30 * DAY).toISOString() });
};
const refresh = (shop: string, now = NOW, over: Parameters<typeof refreshShopifyBilling>[2] = {}) =>
  refreshShopifyBilling(db, shop, { fetch, now, maxAgeMs: 0, planChanged: true, sendEmail: async (e) => void sent.push(e), ...over });
const create = (shopDomain: string, plan: PlanId = "pro", now = NOW) =>
  createShopifyCharge(db, { accountId: "acct", shopDomain, plan, interval: "month", origin: "https://huiformula.com" }, { fetch, now });
const codeOf = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => (e instanceof ShopifyChargeError ? e.code : e));
const cancels = (shop: string) => fakes.get(shop)!.billingCalls("HuiAppSubscriptionCancel");

describe("an account with nothing but a test charge", () => {
  it.each(["starter", "pro", "agency"] as const)("has the %s tier with a site limit of 1, for the store's own site", async (plan) => {
    const old = await site("old.example");
    const dev = await store(DEV, true, paying(plan, true));
    expect(await getAccountEntitlementById(db, "acct")).toMatchObject({ source: "shopify", plan, siteLimit: 1, onlySiteId: dev });
    expect(await getSiteEntitlementById(db, "acct", dev)).toMatchObject({ source: "shopify", plan, siteLimit: 1 });
    expect(await getSiteEntitlementById(db, "acct", old)).toMatchObject({ source: "none", plan: null, articlesPerSite: 0 });
    expect((await getPaidState(db, acct, dev)).paid).toBe(true);
    expect((await getPaidState(db, acct, old)).paid).toBe(false);
  });

  it("keeps the store's own site active whatever its age and pauses the others, deleting none", async () => {
    await site("older.example");
    const dev = await store(DEV, true, paying("agency", true));
    await site("newer.example");
    await enforceSiteLimit(db, "acct");
    expect(await active()).toEqual([dev]);
    expect(await db.select().from(sites)).toHaveLength(3);
    // A paid plan takes over: the paused sites come back.
    await stripe("pro");
    await enforceSiteLimit(db, "acct");
    expect(await active()).toHaveLength(3);
  });

  it("refuses another site, saying the plan is a test charge, whatever the tier", async () => {
    await store(DEV, true, paying("agency", true));
    const enqueue = vi.fn(async () => {});
    const add = await addSite({ db, user: acct, rawUrl: "https://example.com", now: NOW, dailyTokenCap: 10_000_000, enqueue });
    expect(add).toEqual({ kind: "denied", reason: "site_limit", limit: 1, billedBy: "shopify", testCharge: true });
    expect(await db.select().from(sites)).toHaveLength(1);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("gives HUI's key to the store's site and to no other", async () => {
    const old = await site("old.example");
    const dev = await store(DEV, true, paying("pro", true));
    expect((await getActiveKey(db, "acct", dev))?.source).toBe("house");
    expect(await getActiveKey(db, "acct", old)).toBeNull();
    expect((await loadProviderConfig(db, "acct", "default", dev))?.apiKey).toBe("AIza-house-key");
    expect(await loadProviderConfig(db, "acct", "writer", old)).toBeNull();
  });

  it("allows writes to its own store only, and daily runs of its own site only", async () => {
    const old = await site("old.example");
    const dev = await store(DEV, true, paying("pro", true));
    const real = await store(REAL, false);
    expect(await shopifyWriteBlock(db, dev)).toBeNull();
    expect(await shopifyWriteBlock(db, real)).toBe("no_plan");
    expect([await isSiteEntitled(db, dev), await isSiteEntitled(db, old), await isSiteEntitled(db, real)]).toEqual([true, false, false]);
    const paid = await db.select({ id: sites.id }).from(sites).where(sql`${accountShopifyPaidSql()}`);
    expect(paid).toEqual([{ id: dev }]);
  });

  it("a newly approved test charge starts the first audit of its own site only", async () => {
    await site("old.example");
    const dev = await store(DEV, true);
    charge(DEV, "pro", "month", true);
    const enqueue = vi.fn(async () => {});
    expect(await refresh(DEV, NOW, { startAudit: { dailyTokenCap: 10_000_000, enqueue } })).toBe("active");
    expect((await db.select().from(runs)).map((r) => r.siteId)).toEqual([dev]);
    expect(await active()).toEqual([dev]);
  });

  it("chooses a store again: the test store alone is billed there, with a real store beside it the owner picks", async () => {
    await store(DEV, true, paying("pro", true));
    expect(await planRoute(db, "acct")).toMatchObject({ via: "shopify", billingShop: DEV });
    await store(REAL, false);
    expect(await planRoute(db, "acct")).toMatchObject({ via: "shopify", billingShop: null });
  });
});

describe("an account with a real plan beside a test charge", () => {
  it("Stripe: the tier, the limit and the route stay the card plan's; the test store may be written to", async () => {
    await stripe("starter");
    const own = await site("own.example");
    const dev = await store(DEV, true, paying("agency", true));
    const real = await store(REAL, false);
    const e = await getAccountEntitlementById(db, "acct");
    expect(e).toMatchObject({ source: "subscription", plan: "starter", siteLimit: 1, canManageBilling: true });
    expect(e.onlySiteId).toBeUndefined();
    expect(await getShopifyAccountPlan(db, "acct")).toBeNull();
    expect((await shopifyTestStores(db, "acct")).map((s) => s.shopDomain)).toEqual([DEV]);
    expect(await planRoute(db, "acct")).toEqual({ via: "stripe" });
    await enforceSiteLimit(db, "acct");
    expect(await active()).toEqual([own]);
    expect(await shopifyWriteBlock(db, dev)).toBeNull();
    expect(await shopifyWriteBlock(db, real)).toBe("move_from_stripe");
  });

  it("a real Shopify charge: a higher test charge adds nothing", async () => {
    const real = await store(REAL, false, paying("starter", false));
    const dev = await store(DEV, true, paying("agency", true));
    expect(await getShopifyAccountPlan(db, "acct")).toMatchObject({ billing: { shopDomain: REAL, plan: "starter" }, others: [] });
    expect(await getAccountEntitlementById(db, "acct")).toMatchObject({ plan: "starter", siteLimit: 1, billedBy: { shopDomain: REAL } });
    await enforceSiteLimit(db, "acct");
    expect(await active()).toEqual([real]);
    expect(await shopifyWriteBlock(db, dev)).toBeNull();
  });

  it("paid time left: a higher test charge adds nothing", async () => {
    await remainder("starter");
    await store(DEV, true, paying("agency", true));
    expect(await getAccountEntitlementById(db, "acct")).toMatchObject({ plan: "starter", siteLimit: 1, billedBy: { endsAt: FAR } });
  });

  it("the beta list: a test charge takes nothing away", async () => {
    vi.stubEnv("HUI_BETA_EMAILS", "a@x.com");
    const own = await site("own.example");
    const dev = await store(DEV, true, paying("starter", true));
    expect(await getAccountEntitlementById(db, "acct")).toMatchObject({ source: "beta", plan: "agency" });
    await enforceSiteLimit(db, "acct");
    expect(await active()).toEqual([own, dev].sort());
  });
});

describe("creating a charge", () => {
  it("a test charge elsewhere never blocks a real store's first charge", async () => {
    await store(DEV, true, paying("agency", true));
    await store(REAL, false);
    expect(await create(REAL)).toHaveProperty("confirmationUrl");
    expect(fakes.get(REAL)!.billingCalls("HuiAppSubscriptionCreate")[0]!.variables).toMatchObject({ test: false, replacementBehavior: "STANDARD" });
  });

  it("a real charge elsewhere never blocks a development store's test charge", async () => {
    await store(REAL, false, paying("pro", false));
    await store(DEV, true);
    expect(await create(DEV)).toHaveProperty("confirmationUrl");
  });

  it("one test charge per account between development stores, and one real one between real stores", async () => {
    await store(DEV, true, paying("pro", true));
    await store(DEV_B, true);
    expect(await codeOf(create(DEV_B))).toBe("other_store_billed");
    await store(REAL, false, paying("pro", false));
    await store("real-store-b.myshopify.com", false);
    expect(await codeOf(create("real-store-b.myshopify.com"))).toBe("other_store_billed");
  });

  it("a test charge waiting for approval doesn't hold a real store, and still holds another development store", async () => {
    await store(DEV, true);
    await store(DEV_B, true);
    await store(REAL, false);
    await create(DEV);
    expect(await codeOf(create(DEV_B))).toBe("other_store_billed");
    expect(await create(REAL)).toHaveProperty("confirmationUrl");
    // And now a real one waits: it doesn't hold the development store's change.
    expect(await create(DEV, "agency")).toHaveProperty("confirmationUrl");
  });

  it("a waiting charge in a store HUI can't ask about still holds", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await store(DEV, true);
    await store(REAL, false);
    await create(DEV);
    fakes.get(DEV)!.store.graphqlStatuses = [503, 503, 503, 503];
    expect(await codeOf(create(REAL))).toBe("other_store_billed");
  });
});

describe("the duplicate check of a read", () => {
  it("a real charge is never cancelled as a duplicate of a test one", async () => {
    await store(DEV, true, paying("agency", true));
    const real = await store(REAL, false);
    const c = charge(REAL, "starter", "month", false);
    expect(await refresh(REAL)).toBe("active");
    expect(cancels(REAL)).toEqual([]);
    expect(await stored(REAL)).toMatchObject({ billingStatus: "active", billingSubscriptionId: c.id });
    expect(sent).toEqual([]);
    // The real plan is the account's now: Starter keeps the oldest site, the development store's.
    expect(await getAccountEntitlementById(db, "acct")).toMatchObject({ plan: "starter", billedBy: { shopDomain: REAL } });
    expect(await active()).not.toContain(real);
  });

  it("a test charge is no duplicate of a real one, and clears no paid time", async () => {
    await store(REAL, false, paying("starter", false));
    await remainder("starter");
    await store(DEV, true);
    charge(DEV, "agency", "month", true);
    expect(await refresh(DEV)).toBe("active");
    expect(cancels(DEV)).toEqual([]);
    expect(await db.select().from(shopifyPlanRemainders)).toHaveLength(1);
  });

  it("a second test charge is still a duplicate", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await store(DEV, true, paying("pro", true));
    await store(DEV_B, true);
    charge(DEV_B, "pro", "month", true);
    expect(await refresh(DEV_B)).toBe("none");
    expect(cancels(DEV_B)).toHaveLength(1);
  });

  it("a test charge replaced by a real one on the same tier applies the full site limit", async () => {
    const old = await site("old.example");
    const shop = await store(REAL, false, paying("pro", true));
    await enforceSiteLimit(db, "acct");
    expect(await active()).toEqual([shop]);
    const real = charge(REAL, "pro", "month", false);
    await db.insert(shopifyCreatedCharges).values({ id: real.id, shopDomain: REAL, plan: "pro", interval: "month", replacementBehavior: "STANDARD" });
    expect(await refresh(REAL)).toBe("active");
    expect(await active()).toEqual([old, shop].sort());
  });
});

describe("a reviewer on a development store", () => {
  it("chooses, changes through all three tiers, and is never asked to pause or pay elsewhere", async () => {
    const dev = await store(DEV, true);
    const fake = fakes.get(DEV)!;
    let at = NOW;
    for (const plan of ["starter", "pro", "agency", "starter"] as const) {
      at = new Date(at.getTime() + 3_600_000);
      expect(await create(DEV, plan, at)).toHaveProperty("confirmationUrl");
      fake.approveAppSubscription(fake.store.billing.subscriptions.at(-1)!.id, at);
      at = new Date(at.getTime() + 60_000);
      expect(await refresh(DEV, at)).toBe("active");
      expect(await getSiteEntitlementById(db, "acct", dev)).toMatchObject({ source: "shopify", plan });
      expect(await shopifyWriteBlock(db, dev)).toBeNull();
    }
    expect(await active()).toEqual([dev]);
  });
});
