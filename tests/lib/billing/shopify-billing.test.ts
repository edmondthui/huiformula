import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  afterShopifyLinkChange,
  refreshEndedShopifyBilling,
  refreshShopifyBilling,
  refreshStaleShopifyBilling,
  SHOPIFY_BILLING_MIN_GAP_MS,
  SHOPIFY_BILLING_STALE_MS,
} from "@/lib/billing/shopify-billing";
import { getAccountEntitlementById } from "@/lib/billing/entitlement";
import { shopifyChargeFor, type Interval, type PlanId, type ShopifyReplacementBehavior } from "@/lib/billing/plans";
import type { Email } from "@/lib/billing/notify";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import { encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { connections, runs, shopifyCreatedCharges, shopifyInstallations, shopifyPlanRemainders, sites, stripeEvents, subscriptions, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";
import { fakeShopify, type FakeAppSubscription, type FakeShopify } from "../../helpers/fake-shopify";
import { SHOPIFY_PENDING_HOLD_MS } from "@/lib/billing/shopify-charge";
import { unlinkShopifyStore } from "@/lib/connectors/shopify-installation";

const SHOP = "hui-dev-test.myshopify.com";
const SHOP_B = "hui-dev-test-b.myshopify.com";
const NOW = new Date("2026-12-16T12:00:00Z");
const DAY = 24 * 60 * 60_000;
const HOUR = 60 * 60_000;
let db: Db;
let fake: FakeShopify;
/** Extra fake stores by shop domain, behind the same fetch. */
let others: Map<string, FakeShopify>;
let fetch: FetchLike;
let siteId: string;
let sent: Email[];
const sendEmail = async (e: Email) => {
  sent.push(e);
};

async function installation(f: FakeShopify, over: Partial<typeof shopifyInstallations.$inferInsert> = {}) {
  const s = f.store.shop;
  await db.insert(shopifyInstallations).values({
    shopDomain: s,
    shopGid: "gid://shopify/Shop/1",
    appId: f.store.clientId,
    scopes: f.store.scope,
    status: "active",
    installedAt: new Date("2026-12-01T00:00:00Z"),
    accessEnc: encryptSecret(f.store.accessToken, SECRET_CONTEXT.shopifyAccessToken(s)),
    refreshEnc: encryptSecret(f.store.refreshToken, SECRET_CONTEXT.shopifyRefreshToken(s)),
    tokenExpiresAt: new Date(NOW.getTime() + 300 * DAY),
    refreshExpiresAt: new Date(NOW.getTime() + 400 * DAY),
    ...over,
  });
}

/** Another installed store with its own fake, reachable through `fetch`. */
async function otherStore(shop: string, over: Partial<typeof shopifyInstallations.$inferInsert> = {}): Promise<FakeShopify> {
  const f = fakeShopify({ shop });
  others.set(shop, f);
  await installation(f, over);
  return f;
}

/** A HUI charge in the fake store, as Shopify keeps it. */
const charge = (f: FakeShopify, plan: PlanId, interval: Interval, over: Partial<FakeAppSubscription> = {}) => {
  const c = shopifyChargeFor(plan, interval);
  return f.addAppSubscription({ name: c.name, amount: c.amount, interval: c.interval, ...over });
};

/** The stored row of a store paying `plan`. */
const paying = (plan: PlanId, interval: Interval, subscriptionId: string, periodEnd: Date | null = new Date(NOW.getTime() + 20 * DAY)) => ({
  billingStatus: "active" as const,
  billingPlan: plan,
  billingInterval: interval,
  billingPeriodEnd: periodEnd,
  billingSubscriptionId: subscriptionId,
  billingCheckedAt: new Date(NOW.getTime() - HOUR),
});

const setStored = (values: Partial<typeof shopifyInstallations.$inferInsert>, shop = SHOP) =>
  db.update(shopifyInstallations).set(values).where(eq(shopifyInstallations.shopDomain, shop));
const stored = async (shop = SHOP) => (await db.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, shop)))[0];
const remainders = () => db.select().from(shopifyPlanRemainders);
const refresh = (now = NOW, over: Parameters<typeof refreshShopifyBilling>[2] = {}) => refreshShopifyBilling(db, SHOP, { fetch, now, sendEmail, ...over });
const reads = (f = fake) => f.graphqlCalls().filter((c) => c.operation?.startsWith("HuiAppSubscriptions"));
const pausedIds = async () => (await db.select({ id: sites.id, pausedAt: sites.pausedAt }).from(sites)).filter((r) => r.pausedAt !== null).map((r) => r.id);

beforeEach(async () => {
  vi.unstubAllEnvs();
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  db = await createTestDb();
  fake = fakeShopify();
  others = new Map();
  sent = [];
  vi.stubEnv("SHOPIFY_CLIENT_ID", fake.store.clientId);
  vi.stubEnv("SHOPIFY_CLIENT_SECRET", fake.store.clientSecret);
  fetch = (url, init) => (others.get(new URL(url).host) ?? fake).fetch(url, init);
  await db.insert(user).values({ id: "acct", name: "A", email: "a@x.com", emailVerified: true });
  const [site] = await db.insert(sites).values({ accountId: "acct", url: "https://hui-dev-test.example/", domain: "hui-dev-test.example" }).returning();
  siteId = site.id;
  await installation(fake);
  await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("refreshShopifyBilling reads the Admin API", () => {
  it("stores the tier, interval, cycle end, subscription id and test flag from the Admin API", async () => {
    const sub = charge(fake, "pro", "year", { test: true, currentPeriodEnd: "2027-12-01T00:00:00Z" });
    expect(await refresh()).toBe("active");
    expect(await stored()).toMatchObject({
      billingStatus: "active",
      billingPlan: "pro",
      billingInterval: "year",
      billingPeriodEnd: new Date("2027-12-01T00:00:00Z"),
      billingSubscriptionId: sub.id,
      billingTest: true,
      billingCheckedAt: NOW,
    });
    // One read, with the store's own token.
    const [call] = reads();
    expect(reads()).toHaveLength(1);
    expect(call.token).toBe(fake.store.accessToken);
  });

  it("no active charge clears them", async () => {
    await setStored({ ...paying("pro", "year", "gid://shopify/AppSubscription/1"), billingTest: true });
    charge(fake, "pro", "year", { status: "CANCELLED" });
    expect(await refresh()).toBe("none");
    expect(await stored()).toMatchObject({
      billingStatus: "none",
      billingPlan: null,
      billingInterval: null,
      billingPeriodEnd: null,
      // Kept, so a frozen charge that resumes is recognised as the same one.
      billingSubscriptionId: "gid://shopify/AppSubscription/1",
      billingTest: false,
      billingCheckedAt: NOW,
    });
  });

  it("an Admin API failure keeps the stored answer", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const before = paying("starter", "month", "gid://shopify/AppSubscription/1");
    await setStored(before);
    fake.store.graphqlStatuses = [503];
    expect(await refresh()).toBe("unknown");
    expect(await stored()).toMatchObject(before);

    // A reply of the wrong shape is a failure too, never "no charge".
    fake.on("HuiAppSubscriptions", () => ({ currentAppInstallation: null, shop: { plan: { partnerDevelopment: true } } }));
    expect(await refresh(new Date(NOW.getTime() + SHOPIFY_BILLING_MIN_GAP_MS))).toBe("unknown");
    expect(await stored()).toMatchObject(before);

    // Logged by error name and shop only.
    expect(error).toHaveBeenCalled();
    for (const args of error.mock.calls) {
      const line = args.map(String).join(" ");
      expect(line).not.toContain("shpat_");
      expect(line).toContain(SHOP);
    }
  });

  it("a store in error keeps its stored answer and no request is made", async () => {
    const before = { ...paying("pro", "month", "gid://shopify/AppSubscription/1"), billingCheckedAt: new Date(NOW.getTime() - 7 * HOUR) };
    await setStored({ status: "error", ...before });
    expect(await refresh()).toBe("unknown");
    expect(fake.calls).toHaveLength(0);
    expect(await stored()).toMatchObject({ status: "error", ...before });
    // The daily sweep leaves it alone too.
    expect(await refreshStaleShopifyBilling(db, NOW, fetch)).toEqual({ checked: 0, failed: 0 });
    expect(fake.calls).toHaveLength(0);
  });

  it("an unrecognised charge is Starter and is logged with the shop only", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    fake.addAppSubscription({ name: "Mystery tier", amount: "77.0" });
    expect(await refresh()).toBe("active");
    expect(await stored()).toMatchObject({ billingStatus: "active", billingPlan: "starter" });
    const lines = [...warn.mock.calls, ...error.mock.calls].map((args) => args.map(String).join(" "));
    expect(lines.filter((l) => l.includes("not recognised"))).toEqual([`shopify charge not recognised ${SHOP}`]);
    for (const l of lines) {
      expect(l).not.toContain("Mystery");
      expect(l).not.toContain("77");
    }

    // A known charge logs nothing.
    warn.mockClear();
    fake.store.billing.subscriptions = [];
    charge(fake, "agency", "month");
    await refresh(new Date(NOW.getTime() + HOUR));
    expect(warn.mock.calls.filter((args) => String(args[0]).includes("not recognised"))).toEqual([]);
  });

  it("is unknown with nothing written when the store isn't installed", async () => {
    await setStored({ status: "uninstalled" });
    expect(await refresh()).toBe("unknown");
    expect(await refreshShopifyBilling(db, "other-store.myshopify.com", { fetch, now: NOW })).toBe("unknown");
    expect(fake.calls).toHaveLength(0);
    expect((await stored()).billingCheckedAt).toBeNull();
  });

  it("a second check within the gap makes no request", async () => {
    const sub = charge(fake, "starter", "month");
    expect(await refresh()).toBe("active");
    sub.status = "CANCELLED";
    const soon = new Date(NOW.getTime() + SHOPIFY_BILLING_MIN_GAP_MS - 1000);
    expect(await refresh(soon, { maxAgeMs: 0 })).toBe("active");
    expect(reads()).toHaveLength(1);
    const later = new Date(NOW.getTime() + SHOPIFY_BILLING_MIN_GAP_MS + 1000);
    expect(await refresh(later, { maxAgeMs: 0 })).toBe("none");
    expect(reads()).toHaveLength(2);
  });

  it("two concurrent refreshes make one request", async () => {
    charge(fake, "starter", "month");
    const results = await Promise.all([refresh(NOW, { maxAgeMs: 0 }), refresh(NOW, { maxAgeMs: 0 })]);
    expect(reads()).toHaveLength(1);
    expect(results).toContain("active");
    expect(await stored()).toMatchObject({ billingStatus: "active", billingAttemptedAt: NOW });
  });

  it("a failed check followed by an immediate repeat makes one request, and one after the gap is allowed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    charge(fake, "starter", "month");
    fake.store.graphqlStatuses = [503];
    expect(await refresh(NOW, { maxAgeMs: SHOPIFY_BILLING_STALE_MS })).toBe("unknown");
    expect(await refresh(new Date(NOW.getTime() + 1000), { maxAgeMs: 0 })).toBe("none");
    expect(fake.graphqlCalls()).toHaveLength(1);
    expect(await stored()).toMatchObject({ billingStatus: "none", billingCheckedAt: null, billingAttemptedAt: NOW });
    // A failure stores no answer: retried after the min gap, not after 6 hours.
    expect(await refresh(new Date(NOW.getTime() + SHOPIFY_BILLING_MIN_GAP_MS), { maxAgeMs: SHOPIFY_BILLING_STALE_MS })).toBe("active");
    expect(fake.graphqlCalls()).toHaveLength(2);
  });

  it("a store's first active plan starts its site's first audit, once", async () => {
    const sub = charge(fake, "starter", "month");
    expect(await refresh()).toBe("active");
    const made = await db.select().from(runs).where(eq(runs.siteId, siteId));
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ type: "audit", mode: "beta", status: "queued" });
    // Lapses, then comes back: the site already had its first audit.
    sub.status = "CANCELLED";
    await refresh(new Date(NOW.getTime() + HOUR));
    charge(fake, "starter", "month");
    await refresh(new Date(NOW.getTime() + 2 * HOUR));
    expect(await db.select().from(runs).where(eq(runs.siteId, siteId))).toHaveLength(1);
  });

  it("hands the first audit off when a starter is given", async () => {
    charge(fake, "starter", "month");
    const enqueue = vi.fn(async () => undefined);
    await refresh(NOW, { startAudit: { dailyTokenCap: 10_000_000, enqueue } });
    const [run] = await db.select().from(runs).where(eq(runs.siteId, siteId));
    expect(enqueue).toHaveBeenCalledWith(run.id);
    expect(run.spendReserved).toBe(true);
  });

  it("a store uninstalled while the Admin API answered gets nothing written and no follow-up", async () => {
    charge(fake, "starter", "month");
    const racing: FetchLike = async (url, init) => {
      await setStored({ status: "uninstalled" });
      return fake.fetch(url, init);
    };
    await refreshShopifyBilling(db, SHOP, { fetch: racing, now: NOW });
    expect(await stored()).toMatchObject({ status: "uninstalled", billingStatus: "none", billingCheckedAt: null });
    expect(await db.select().from(runs).where(eq(runs.siteId, siteId))).toHaveLength(0);
  });

  it("a plan that ends re-applies the account's site limit to every site, the store's included", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "starter", interval: "month" });
    const [other] = await db.insert(sites).values({ accountId: "acct", url: "https://other.example/", domain: "other.example" }).returning();
    const [third] = await db.insert(sites).values({ accountId: "acct", url: "https://third.example/", domain: "third.example", createdAt: new Date(Date.now() + 60_000) }).returning();
    await setStored(paying("starter", "month", "gid://shopify/AppSubscription/1"));
    expect(await refresh()).toBe("none");
    // Stripe Starter covers one site: the oldest (the store's) stays, the two newer ones pause.
    expect(new Set(await pausedIds())).toEqual(new Set([other.id, third.id]));
  });

  it("when the plan becomes active every never-audited site of the account gets its first audit once", async () => {
    const [wp] = await db.insert(sites).values({ accountId: "acct", url: "https://wp.example/", domain: "wp.example" }).returning();
    const [audited] = await db.insert(sites).values({ accountId: "acct", url: "https://audited.example/", domain: "audited.example" }).returning();
    await db.insert(runs).values({ siteId: audited.id, type: "audit", mode: "beta", status: "succeeded", tokenBudget: 1 });
    await db.insert(user).values({ id: "other", name: "O", email: "o@x.com", emailVerified: true });
    const [foreign] = await db.insert(sites).values({ accountId: "other", url: "https://foreign.example/", domain: "foreign.example" }).returning();

    const pro = charge(fake, "pro", "month");
    expect(await refresh()).toBe("active");
    const count = async (id: string) => (await db.select().from(runs).where(eq(runs.siteId, id))).length;
    expect(await count(siteId)).toBe(1);
    expect(await count(wp.id)).toBe(1);
    expect(await count(audited.id)).toBe(1);
    expect(await count(foreign.id)).toBe(0);

    // A tier change later starts nothing more.
    pro.status = "CANCELLED";
    charge(fake, "agency", "month");
    await refresh(new Date(NOW.getTime() + HOUR));
    expect(await count(siteId)).toBe(1);
    expect(await count(wp.id)).toBe(1);
  });

  it("a second store linked to an already-paying account starts its site's first audit", async () => {
    await setStored(paying("pro", "month", "gid://shopify/AppSubscription/1"));
    await otherStore(SHOP_B);
    const [second] = await db.insert(sites).values({ accountId: "acct", url: "https://second.example/", domain: "second.example" }).returning();
    await db.insert(connections).values({ siteId: second.id, platform: "shopify", status: "active", shopDomain: SHOP_B, secretEnc: "", capabilities: [] });
    await afterShopifyLinkChange(db, second.id, { now: NOW, added: true });
    expect(await db.select().from(runs).where(eq(runs.siteId, second.id))).toHaveLength(1);
    expect(await db.select().from(runs).where(eq(runs.siteId, siteId))).toHaveLength(1);
  });

  it("linking a store with no plan to an account without one starts nothing", async () => {
    await afterShopifyLinkChange(db, siteId, { now: NOW, added: true });
    expect(await db.select().from(runs)).toHaveLength(0);
  });

  it("a tier change with the same status runs the site-limit follow-up", async () => {
    // A Stripe Starter account (one site) with two more sites, neither paused yet.
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "starter", interval: "month" });
    const [other] = await db.insert(sites).values({ accountId: "acct", url: "https://other.example/", domain: "other.example" }).returning();
    const [newer] = await db.insert(sites).values({ accountId: "acct", url: "https://newer.example/", domain: "newer.example", createdAt: new Date(Date.now() + 60_000) }).returning();
    // No stored cycle end, so no paid time is kept above Starter.
    await setStored(paying("pro", "month", "gid://shopify/AppSubscription/1", null));
    charge(fake, "starter", "month");
    expect(await refresh()).toBe("active");
    expect(await stored()).toMatchObject({ billingStatus: "active", billingPlan: "starter" });
    expect(new Set(await pausedIds())).toEqual(new Set([other.id, newer.id]));
  });

  it("a tier change with the same status re-applies the site limit", async () => {
    // No Stripe plan; three sites, the store's the oldest; stored Pro, Shopify now says Starter.
    const [older] = await db.insert(sites).values({ accountId: "acct", url: "https://other.example/", domain: "other.example", createdAt: new Date(Date.now() + 60_000) }).returning();
    const [newer] = await db.insert(sites).values({ accountId: "acct", url: "https://newer.example/", domain: "newer.example", createdAt: new Date(Date.now() + 120_000) }).returning();
    // No stored cycle end, so no paid time is kept above Starter.
    await setStored(paying("pro", "month", "gid://shopify/AppSubscription/1", null));
    charge(fake, "starter", "month");
    expect(await refresh()).toBe("active");
    expect(await stored()).toMatchObject({ billingStatus: "active", billingPlan: "starter" });
    expect(new Set(await pausedIds())).toEqual(new Set([older.id, newer.id]));
  });

  it("a Stripe-paying account linking its first store gets that site's first audit once", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "month" });
    const enqueue = vi.fn(async () => undefined);
    const startAudit = { dailyTokenCap: 10_000_000, enqueue };
    await afterShopifyLinkChange(db, siteId, { now: NOW, added: true, startAudit });
    await afterShopifyLinkChange(db, siteId, { now: NOW, added: true, startAudit });
    const started = await db.select().from(runs).where(eq(runs.siteId, siteId));
    expect(started).toHaveLength(1);
    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledWith(started[0].id);
  });

  it("unlinking a store starts no audit", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "month" });
    const [plain] = await db.insert(sites).values({ accountId: "acct", url: "https://plain.example/", domain: "plain.example" }).returning();
    await unlinkShopifyStore(db, siteId);
    expect(await db.select().from(runs)).toHaveLength(0);
    // A direct call for an unlink (no `added`) is the same.
    await afterShopifyLinkChange(db, plain.id, { now: NOW });
    expect(await db.select().from(runs)).toHaveLength(0);
  });

  it("an interval change alone does not touch sites", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "starter", interval: "month" });
    await db.insert(sites).values({ accountId: "acct", url: "https://other.example/", domain: "other.example" });
    await db.insert(sites).values({ accountId: "acct", url: "https://newer.example/", domain: "newer.example", createdAt: new Date(Date.now() + 60_000) });
    const sub = charge(fake, "pro", "year");
    await setStored(paying("pro", "month", sub.id));
    expect(await refresh()).toBe("active");
    expect(await stored()).toMatchObject({ billingPlan: "pro", billingInterval: "year", billingCheckedAt: NOW });
    expect(await pausedIds()).toEqual([]);
    expect(await db.select().from(runs).where(eq(runs.siteId, siteId))).toHaveLength(0);
  });

  it("one remainder per account and store", async () => {
    const row = { accountId: "acct", shopDomain: SHOP, shopName: "Hui Dev Test", plan: "pro" as const, interval: "year" as const, endsAt: new Date("2027-12-01T00:00:00Z") };
    await db.insert(shopifyPlanRemainders).values(row);
    await expect(db.insert(shopifyPlanRemainders).values(row)).rejects.toMatchObject({ cause: { message: expect.stringContaining("shopify_plan_remainders_account_shop_uq") } });
    await db.insert(shopifyPlanRemainders).values({ ...row, shopDomain: SHOP_B });
    expect(await remainders()).toHaveLength(2);
  });
});

describe("an approved downgrade keeps the paid tier to the end of its cycle", () => {
  const END = new Date(NOW.getTime() + 20 * DAY);
  let a: FakeAppSubscription;
  let b: FakeAppSubscription;

  /** Stored: `from` (A) to `end`, and HUI's pending change B to `to`; the merchant approved B. */
  async function approvedDowngrade(to: PlanId = "starter", toInterval: Interval = "month", from: PlanId = "pro", fromInterval: Interval = "month", end: Date | null = END) {
    a = charge(fake, from, fromInterval, { currentPeriodEnd: end?.toISOString() ?? null });
    b = charge(fake, to, toInterval, { status: "PENDING", currentPeriodEnd: null, replacementBehavior: "APPLY_ON_NEXT_BILLING_CYCLE" });
    await setStored({ ...paying(from, fromInterval, a.id, end), billingPendingSubscriptionId: b.id, billingPendingCreatedAt: new Date(NOW.getTime() - HOUR) });
    fake.approveAppSubscription(b.id, NOW);
  }

  it("an approved downgrade stores the Starter charge and grants a Pro remainder to the old cycle end", async () => {
    await approvedDowngrade();
    expect(await refresh()).toBe("active");
    expect(await stored()).toMatchObject({
      billingStatus: "active",
      billingPlan: "starter",
      billingInterval: "month",
      // Shopify's answer: counted from the approval, not the old cycle's end.
      billingPeriodEnd: new Date(NOW.getTime() + 30 * DAY),
      billingSubscriptionId: b.id,
      billingPendingSubscriptionId: null,
      billingPendingCreatedAt: null,
    });
    expect(await remainders()).toMatchObject([{ accountId: "acct", shopDomain: SHOP, plan: "pro", interval: "month", endsAt: END }]);
  });

  it("the account stays Pro with 5 sites and no site is paused", async () => {
    for (const d of ["b.example", "c.example", "d.example", "e.example"]) {
      await db.insert(sites).values({ accountId: "acct", url: `https://${d}/`, domain: d });
    }
    await approvedDowngrade();
    await refresh();
    expect(await getAccountEntitlementById(db, "acct", NOW)).toMatchObject({ source: "shopify", plan: "pro", siteLimit: 5 });
    expect(await pausedIds()).toEqual([]);
  });

  it("one second after the old cycle end the account is Starter", async () => {
    await approvedDowngrade();
    await refresh();
    expect((await getAccountEntitlementById(db, "acct", new Date(END.getTime() - 1000))).plan).toBe("pro");
    expect(await getAccountEntitlementById(db, "acct", new Date(END.getTime() + 1000))).toMatchObject({ source: "shopify", plan: "starter" });
  });

  it("annual to monthly on the same tier grants the annual plan's remainder to the year's end", async () => {
    const yearEnd = new Date(NOW.getTime() + 200 * DAY);
    await approvedDowngrade("pro", "month", "pro", "year", yearEnd);
    await refresh();
    expect(await stored()).toMatchObject({ billingPlan: "pro", billingInterval: "month", billingSubscriptionId: b.id });
    expect(await remainders()).toMatchObject([{ plan: "pro", interval: "year", endsAt: yearEnd }]);
  });

  it("a pending id that is not the active charge grants nothing", async () => {
    a = charge(fake, "pro", "month", { currentPeriodEnd: END.toISOString() });
    b = charge(fake, "starter", "month", { status: "PENDING", currentPeriodEnd: null });
    await setStored({ ...paying("pro", "month", a.id), billingPendingSubscriptionId: b.id, billingPendingCreatedAt: NOW });
    expect(await refresh()).toBe("active");
    expect(await stored()).toMatchObject({ billingPlan: "pro", billingSubscriptionId: a.id, billingPendingSubscriptionId: b.id });
    expect(await remainders()).toEqual([]);
  });

  it("an active charge HUI has no pending id for keeps the paid time above it too, and clears no remainder before it is billed", async () => {
    // Remainders left by uninstalled stores of the same account.
    const gone = { accountId: "acct", interval: "month" as const, endsAt: END };
    await db.insert(shopifyPlanRemainders).values([
      { ...gone, shopDomain: "gone-store.myshopify.com", plan: "agency" },
      { ...gone, shopDomain: "gone-store-b.myshopify.com", plan: "starter" },
    ]);
    a = charge(fake, "agency", "month", { status: "CANCELLED" });
    const c = charge(fake, "pro", "month");
    await setStored(paying("agency", "month", a.id));
    expect(await refresh()).toBe("active");
    expect(await stored()).toMatchObject({ billingPlan: "pro", billingSubscriptionId: c.id });
    expect((await remainders()).map((r) => [r.shopDomain, r.plan]).sort()).toEqual([["gone-store-b.myshopify.com", "starter"], ["gone-store.myshopify.com", "agency"], [SHOP, "agency"]]);
  });

  it("a new charge at the remainder's level keeps it; one above it clears it", async () => {
    await approvedDowngrade();
    await refresh();
    const approve = async (plan: PlanId, at: Date, replacementBehavior: ShopifyReplacementBehavior) => {
      const c = charge(fake, plan, "month", { status: "PENDING", currentPeriodEnd: null, replacementBehavior });
      await setStored({ billingPendingSubscriptionId: c.id, billingPendingCreatedAt: at });
      await db.insert(shopifyCreatedCharges).values({ id: c.id, shopDomain: SHOP, plan, interval: "month", replacementBehavior });
      fake.approveAppSubscription(c.id, at);
      await refresh(at);
      expect(await stored()).toMatchObject({ billingPlan: plan, billingSubscriptionId: c.id, billingPendingSubscriptionId: null });
    };
    await approve("pro", new Date(NOW.getTime() + HOUR), "APPLY_ON_NEXT_BILLING_CYCLE");
    expect(await remainders()).toMatchObject([{ plan: "pro", endsAt: END }]);
    await approve("agency", new Date(NOW.getTime() + 2 * HOUR), "STANDARD");
    expect(await remainders()).toEqual([]);
  });

  it("the same plan bought again after a cancel covers the time left; one that replaces a live charge doesn't", async () => {
    const left = { accountId: "acct", shopDomain: SHOP, shopName: null, plan: "pro" as const, interval: "month" as const, endsAt: new Date(NOW.getTime() + 10 * DAY) };
    await db.insert(shopifyPlanRemainders).values(left);
    const again = charge(fake, "pro", "month", { currentPeriodEnd: new Date(NOW.getTime() + 30 * DAY).toISOString() });
    expect(await refresh()).toBe("active");
    expect(await remainders()).toEqual([]);

    // Replacing a live charge, it says nothing about the time left, which stays as it was.
    again.status = "CANCELLED";
    charge(fake, "pro", "month", { currentPeriodEnd: new Date(NOW.getTime() + 30 * DAY).toISOString() });
    await db.insert(shopifyPlanRemainders).values(left);
    await setStored(paying("starter", "month", "gid://shopify/AppSubscription/1"));
    expect(await refresh(new Date(NOW.getTime() + HOUR))).toBe("active");
    expect(await remainders()).toMatchObject([{ plan: "pro", endsAt: left.endsAt }]);
  });

  it("a frozen charge that resumes is not a new charge: it clears no paid time", async () => {
    const x = charge(fake, "pro", "month");
    await setStored(paying("pro", "month", x.id));
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: "gone-store.myshopify.com", plan: "starter", interval: "month", endsAt: END });
    x.status = "FROZEN";
    expect(await refresh()).toBe("none");
    x.status = "ACTIVE";
    expect(await refresh(new Date(NOW.getTime() + HOUR))).toBe("active");
    expect(await stored()).toMatchObject({ billingStatus: "active", billingPlan: "pro", billingSubscriptionId: x.id });
    expect(await remainders()).toHaveLength(1);
  });

  it.each([
    ["month", new Date(NOW.getTime() - HOUR), new Date(NOW.getTime() - HOUR + 30 * DAY)],
    ["month", new Date(NOW.getTime() - 31 * DAY), new Date(NOW.getTime() + 29 * DAY)],
    ["year", new Date("2026-12-10T08:00:00Z"), new Date("2027-12-10T08:00:00Z")],
  ] as const)("a downgrade approved after a %s cycle ended %s unseen keeps the tier to the renewed cycle's end", async (interval, end, renewed) => {
    await approvedDowngrade("starter", "month", "pro", interval);
    await setStored({ billingPeriodEnd: end });
    expect(await refresh()).toBe("active");
    expect(await remainders()).toMatchObject([{ plan: "pro", interval, endsAt: renewed }]);
  });

  it("a cycle end that has passed on a charge with no interval is not rolled forward", async () => {
    await approvedDowngrade();
    await setStored({ billingPeriodEnd: new Date(NOW.getTime() - HOUR), billingInterval: null });
    await refresh();
    expect(await remainders()).toEqual([]);
  });

  it("an approved downgrade of a test charge leaves no remainder", async () => {
    await approvedDowngrade();
    await setStored({ billingTest: true });
    expect(await refresh()).toBe("active");
    expect(await stored()).toMatchObject({ billingPlan: "starter" });
    expect(await remainders()).toEqual([]);
  });

  it.each([
    ["no stored cycle end", null],
    ["one more than 366 days ahead", new Date(NOW.getTime() + 367 * DAY)],
  ])("a downgrade with %s grants nothing", async (_label, end) => {
    await approvedDowngrade("starter", "month", "pro", "month", end);
    expect(await refresh()).toBe("active");
    expect(await stored()).toMatchObject({ billingPlan: "starter", billingSubscriptionId: b.id, billingPendingSubscriptionId: null });
    expect(await remainders()).toEqual([]);
  });

  it("a store linked to no account grants nothing", async () => {
    await db.delete(connections);
    await approvedDowngrade();
    expect(await refresh()).toBe("active");
    expect(await stored()).toMatchObject({ billingPlan: "starter", billingSubscriptionId: b.id });
    expect(await remainders()).toEqual([]);
  });

  it("a second downgrade keeps the better remainder", async () => {
    // Agency → Pro, then Pro → Starter: the remainder stays Agency to its end.
    await approvedDowngrade("pro", "month", "agency", "month");
    await refresh();
    expect(await remainders()).toMatchObject([{ plan: "agency", endsAt: END }]);
    const c = charge(fake, "starter", "month", { status: "PENDING", currentPeriodEnd: null, replacementBehavior: "APPLY_ON_NEXT_BILLING_CYCLE" });
    await setStored({ billingPendingSubscriptionId: c.id, billingPendingCreatedAt: NOW });
    const later = new Date(NOW.getTime() + HOUR);
    fake.approveAppSubscription(c.id, later);
    await refresh(later);
    expect(await stored()).toMatchObject({ billingPlan: "starter", billingSubscriptionId: c.id });
    expect(await remainders()).toMatchObject([{ plan: "agency", interval: "month", endsAt: END }]);
    expect((await getAccountEntitlementById(db, "acct", later)).plan).toBe("agency");
  });

  it("a repeat refresh with the same subscription id leaves the remainder alone", async () => {
    await approvedDowngrade();
    await refresh();
    const [before] = await remainders();
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: "gone-store.myshopify.com", plan: "starter", interval: "month", endsAt: END });
    expect(await refresh(new Date(NOW.getTime() + HOUR), { maxAgeMs: 0 })).toBe("active");
    expect(reads()).toHaveLength(2);
    const after = await remainders();
    expect(after).toHaveLength(2);
    expect(after.find((r) => r.shopDomain === SHOP)).toEqual(before);
  });
});

describe("a store relinked to another account during the read", () => {
  it("writes the store's own row but grants or clears nothing for either account", async () => {
    await db.insert(user).values({ id: "other", name: "O", email: "o@x.com", emailVerified: true });
    await db.insert(shopifyPlanRemainders).values({ accountId: "other", shopDomain: "gone-store.myshopify.com", plan: "agency", interval: "month", endsAt: new Date(NOW.getTime() + 5 * DAY) });
    const END = new Date(NOW.getTime() + 20 * DAY);
    const a = charge(fake, "pro", "month", { currentPeriodEnd: END.toISOString() });
    const b = charge(fake, "starter", "month", { status: "PENDING", currentPeriodEnd: null, replacementBehavior: "APPLY_ON_NEXT_BILLING_CYCLE" });
    await setStored({ ...paying("pro", "month", a.id, END), billingPendingSubscriptionId: b.id, billingPendingCreatedAt: NOW });
    fake.approveAppSubscription(b.id, NOW);
    // The site moves to another account once the first account's lock is taken.
    const orig = db.transaction.bind(db);
    let moved = false;
    vi.spyOn(db, "transaction").mockImplementation(((fn: (tx: unknown) => Promise<unknown>) =>
      orig(async (tx) => {
        const exec = tx.execute.bind(tx);
        (tx as { execute: unknown }).execute = async (q: Parameters<typeof exec>[0]) => {
          const r = await exec(q);
          if (!moved) {
            moved = true;
            await tx.update(sites).set({ accountId: "other" }).where(eq(sites.id, siteId));
          }
          return r;
        };
        return fn(tx);
      })) as unknown as typeof db.transaction);
    expect(await refresh()).toBe("active");
    vi.mocked(db.transaction).mockRestore();
    expect(moved).toBe(true);
    expect(await stored()).toMatchObject({ billingPlan: "starter", billingSubscriptionId: b.id });
    // No remainder for the first account; the other account's remainder is untouched.
    expect(await remainders()).toMatchObject([{ accountId: "other", shopDomain: "gone-store.myshopify.com" }]);
  });
});

describe("the pending charge", () => {
  it.each(["DECLINED", "EXPIRED", "CANCELLED"] as const)("a pending first charge Shopify reports %s is cleared at the next read", async (status) => {
    const b = charge(fake, "pro", "month", { status: "PENDING", currentPeriodEnd: null });
    await setStored({ billingPendingSubscriptionId: b.id, billingPendingCreatedAt: NOW });
    b.status = status;
    expect(await refresh()).toBe("none");
    expect(await stored()).toMatchObject({ billingStatus: "none", billingPendingSubscriptionId: null, billingPendingCreatedAt: null });
    // The read asked Shopify for that subscription by id.
    expect(reads()[0].variables).toEqual({ pendingId: b.id });
  });

  it("a pending id Shopify no longer knows is cleared", async () => {
    await setStored({ billingPendingSubscriptionId: "gid://shopify/AppSubscription/404404", billingPendingCreatedAt: NOW });
    expect(await refresh()).toBe("none");
    expect(await stored()).toMatchObject({ billingPendingSubscriptionId: null, billingPendingCreatedAt: null });
  });

  it("a pending charge older than the hold is cleared even while Shopify still shows it pending", async () => {
    const b = charge(fake, "pro", "month", { status: "PENDING", currentPeriodEnd: null });
    await setStored({ billingPendingSubscriptionId: b.id, billingPendingCreatedAt: new Date(NOW.getTime() - SHOPIFY_PENDING_HOLD_MS - 1000) });
    expect(await refresh()).toBe("none");
    expect(await stored()).toMatchObject({ billingPendingSubscriptionId: null, billingPendingCreatedAt: null });
  });

  it("a newer pending id written between the read and the write is kept", async () => {
    const old = charge(fake, "pro", "month", { status: "DECLINED", currentPeriodEnd: null });
    const active = charge(fake, "starter", "month");
    await setStored({ billingPendingSubscriptionId: old.id, billingPendingCreatedAt: new Date(NOW.getTime() - HOUR) });
    const NEWER = "gid://shopify/AppSubscription/77777777";
    // createShopifyCharge records a new pending change while the read is on its way back.
    const racing: FetchLike = async (url, init) => {
      const res = await fake.fetch(url, init);
      await setStored({ billingPendingSubscriptionId: NEWER, billingPendingCreatedAt: NOW });
      return res;
    };
    expect(await refreshShopifyBilling(db, SHOP, { fetch: racing, now: NOW, sendEmail })).toBe("active");
    expect(await stored()).toMatchObject({ billingSubscriptionId: active.id, billingPendingSubscriptionId: NEWER, billingPendingCreatedAt: NOW });
  });

  it("a pending charge still waiting for approval stays", async () => {
    const b = charge(fake, "pro", "month", { status: "PENDING", currentPeriodEnd: null });
    await setStored({ billingPendingSubscriptionId: b.id, billingPendingCreatedAt: NOW });
    expect(await refresh()).toBe("none");
    expect(await stored()).toMatchObject({ billingPendingSubscriptionId: b.id, billingPendingCreatedAt: NOW });
  });

  it("a pending first charge that became active is stored and the pending columns are cleared", async () => {
    const b = charge(fake, "pro", "month", { status: "PENDING", currentPeriodEnd: null, replacementBehavior: "STANDARD" });
    await setStored({ billingPendingSubscriptionId: b.id, billingPendingCreatedAt: NOW });
    fake.approveAppSubscription(b.id, NOW);
    expect(await refresh()).toBe("active");
    expect(await stored()).toMatchObject({ billingPlan: "pro", billingSubscriptionId: b.id, billingPendingSubscriptionId: null, billingPendingCreatedAt: null });
    expect(await remainders()).toEqual([]);
  });
});

describe("a second store's charge while another store bills the account", () => {
  beforeEach(async () => {
    // SHOP_B is the account's billing store (stored active Pro).
    await otherStore(SHOP_B, paying("pro", "month", "gid://shopify/AppSubscription/5"));
    const [second] = await db.insert(sites).values({ accountId: "acct", url: "https://second.example/", domain: "second.example" }).returning();
    await db.insert(connections).values({ siteId: second.id, platform: "shopify", status: "active", shopDomain: SHOP_B, secretEnc: "", capabilities: [] });
  });

  it("is cancelled with a prorated credit, counts as nothing, and the operator is alerted once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const dup = charge(fake, "starter", "month");
    expect(await refresh()).toBe("none");
    expect(await stored()).toMatchObject({ billingStatus: "none", billingPlan: null, billingSubscriptionId: null });
    expect(fake.billingCalls("HuiAppSubscriptionCancel").map((c) => c.variables)).toEqual([{ id: dup.id, prorate: true }]);
    expect(dup.status).toBe("CANCELLED");
    // The account is billed by SHOP_B only.
    expect(await getAccountEntitlementById(db, "acct", NOW)).toMatchObject({ plan: "pro", billedBy: { shopDomain: SHOP_B } });

    expect(sent).toHaveLength(1);
    const text = `${sent[0].subject} ${sent[0].html}`;
    for (const want of ["acct", SHOP, SHOP_B]) expect(text).toContain(want);
    for (const secret of ["a@x.com", "shpat_", dup.id, "AppSubscription"]) expect(text).not.toContain(secret);
    for (const args of warn.mock.calls) expect(args.map(String).join(" ")).not.toContain("AppSubscription");

    // A later read finds it cancelled: nothing more is sent.
    expect(await refresh(new Date(NOW.getTime() + HOUR))).toBe("none");
    expect(sent).toHaveLength(1);
  });

  it("a cancel that fails is tried again at the next read, without a second alert", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const dup = charge(fake, "starter", "month");
    fake.store.userErrors.HuiAppSubscriptionCancel = [{ field: ["id"], message: "Try later" }];
    expect(await refresh()).toBe("none");
    expect(dup.status).toBe("ACTIVE");
    expect(sent).toHaveLength(1);
    delete fake.store.userErrors.HuiAppSubscriptionCancel;
    expect(await refresh(new Date(NOW.getTime() + HOUR))).toBe("none");
    expect(dup.status).toBe("CANCELLED");
    expect(fake.billingCalls("HuiAppSubscriptionCancel")).toHaveLength(2);
    expect(sent).toHaveLength(1);
    expect(await stored()).toMatchObject({ billingStatus: "none" });
  });

  it("an alert that could not be sent is sent at the next read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const dup = charge(fake, "starter", "month");
    fake.store.userErrors.HuiAppSubscriptionCancel = [{ field: ["id"], message: "Try later" }];
    await refresh(NOW, { sendEmail: async () => Promise.reject(new Error("mail down")) });
    expect(await db.select().from(stripeEvents)).toEqual([]);
    delete fake.store.userErrors.HuiAppSubscriptionCancel;
    await refresh(new Date(NOW.getTime() + HOUR));
    expect(dup.status).toBe("CANCELLED");
    expect(sent).toHaveLength(1);
  });

  it("a new charge in the account's best store is kept when another store also has a stored charge", async () => {
    // This store is the best (Agency over SHOP_B's Pro) and changes plan: nothing is cancelled.
    const old = charge(fake, "agency", "month", { status: "CANCELLED" });
    await setStored(paying("agency", "month", old.id));
    const next = charge(fake, "agency", "year");
    expect(await refresh()).toBe("active");
    expect(await stored()).toMatchObject({ billingStatus: "active", billingPlan: "agency", billingInterval: "year", billingSubscriptionId: next.id });
    expect(fake.billingCalls("HuiAppSubscriptionCancel")).toHaveLength(0);
    expect(sent).toEqual([]);
    expect(await db.select().from(stripeEvents)).toEqual([]);
  });

  it("a charge HUI created in this store (its pending id) is never a duplicate", async () => {
    const b = charge(fake, "agency", "month", { status: "PENDING", currentPeriodEnd: null, replacementBehavior: "STANDARD" });
    await setStored({ billingPendingSubscriptionId: b.id, billingPendingCreatedAt: NOW });
    fake.approveAppSubscription(b.id, NOW);
    expect(await refresh()).toBe("active");
    expect(await stored()).toMatchObject({ billingStatus: "active", billingPlan: "agency", billingSubscriptionId: b.id });
    expect(fake.billingCalls("HuiAppSubscriptionCancel")).toHaveLength(0);
    expect(sent).toEqual([]);
  });

  it("the billing store's own plan change is not a duplicate", async () => {
    await db.delete(connections).where(eq(connections.shopDomain, SHOP_B));
    charge(fake, "starter", "month");
    expect(await refresh()).toBe("active");
    expect(fake.billingCalls("HuiAppSubscriptionCancel")).toHaveLength(0);
    expect(sent).toEqual([]);
  });
});

describe("refreshEndedShopifyBilling", () => {
  it("leaves a store alone while its paid time runs: a waiting charge's own period end means nothing then", async () => {
    const sub = charge(fake, "starter", "month");
    await setStored(paying("starter", "month", sub.id, new Date(NOW.getTime() - HOUR)));
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: null, plan: "pro", interval: "year", endsAt: new Date(NOW.getTime() + HOUR) });
    expect(await refreshEndedShopifyBilling(db, NOW, fetch)).toEqual({ checked: 0, failed: 0 });
    expect(await refreshEndedShopifyBilling(db, new Date(NOW.getTime() + 2 * HOUR), fetch)).toEqual({ checked: 1, failed: 0 });
  });

  const PAST = new Date(NOW.getTime() - HOUR);

  it("re-reads only stores whose stored cycle end has passed, however fresh the answer", async () => {
    const sub = charge(fake, "pro", "month", { currentPeriodEnd: new Date(NOW.getTime() + 30 * DAY).toISOString() });
    await setStored(paying("pro", "month", sub.id, PAST));
    const ahead = await otherStore("ahead-store.myshopify.com", paying("pro", "month", "gid://shopify/AppSubscription/2"));
    const unpaid = await otherStore("unpaid-store.myshopify.com", { billingPeriodEnd: PAST });
    const broken = await otherStore("broken-store.myshopify.com", { ...paying("pro", "month", "gid://shopify/AppSubscription/3", PAST), status: "error" });
    expect(await refreshEndedShopifyBilling(db, NOW, fetch)).toEqual({ checked: 1, failed: 0 });
    expect((await stored()).billingPeriodEnd).toEqual(new Date(NOW.getTime() + 30 * DAY));
    for (const f of [ahead, unpaid, broken]) expect(f.calls).toHaveLength(0);
    // Renewed: not due any more.
    expect(await refreshEndedShopifyBilling(db, new Date(NOW.getTime() + HOUR), fetch)).toEqual({ checked: 0, failed: 0 });
  });

  it("an error on one store never stops the others", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await setStored(paying("pro", "month", "gid://shopify/AppSubscription/1", PAST));
    fake.store.graphqlStatuses = [500];
    const next = await otherStore("next-store.myshopify.com", paying("pro", "month", "gid://shopify/AppSubscription/2", PAST));
    expect(await refreshEndedShopifyBilling(db, NOW, fetch)).toEqual({ checked: 1, failed: 1 });
    expect(reads(next)).toHaveLength(1);
  });

  it("starts no new check once its time budget is spent", async () => {
    await setStored(paying("pro", "month", "gid://shopify/AppSubscription/1", PAST));
    await otherStore("next-store.myshopify.com", paying("pro", "month", "gid://shopify/AppSubscription/2", PAST));
    let t = 0;
    expect(await refreshEndedShopifyBilling(db, NOW, fetch, { budgetMs: 50, clock: () => (t += 40) - 40 })).toEqual({ checked: 1, failed: 0 });
  });
});

describe("refreshStaleShopifyBilling", () => {
  it("the stale sweep checks only active installations older than six hours", async () => {
    await setStored({ billingCheckedAt: new Date(NOW.getTime() - 7 * HOUR) });
    const fresh = await otherStore("fresh-store.myshopify.com", { billingCheckedAt: new Date(NOW.getTime() - HOUR) });
    const never = await otherStore("never-store.myshopify.com");
    const gone = await otherStore("gone-store.myshopify.com", { status: "uninstalled" });
    charge(never, "starter", "month");
    expect(await refreshStaleShopifyBilling(db, NOW, fetch)).toEqual({ checked: 2, failed: 0 });
    expect(reads()).toHaveLength(1);
    expect(reads(never)).toHaveLength(1);
    expect(fresh.calls).toHaveLength(0);
    expect(gone.calls).toHaveLength(0);
    expect((await stored("never-store.myshopify.com")).billingStatus).toBe("active");
    expect((await stored("fresh-store.myshopify.com")).billingCheckedAt).toEqual(new Date(NOW.getTime() - HOUR));
  });

  it("does nothing when the Shopify app isn't configured", async () => {
    vi.stubEnv("SHOPIFY_CLIENT_SECRET", "");
    expect(await refreshStaleShopifyBilling(db, NOW, fetch)).toEqual({ checked: 0, failed: 0 });
    expect(fake.calls).toHaveLength(0);
  });

  it("the sweep asks a failing store once per run, and skips one attempted within the min gap", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fake.store.graphqlStatuses = [500];
    expect(await refreshStaleShopifyBilling(db, NOW, fetch)).toEqual({ checked: 0, failed: 1 });
    expect(fake.graphqlCalls()).toHaveLength(1);
    expect(await refreshStaleShopifyBilling(db, new Date(NOW.getTime() + SHOPIFY_BILLING_MIN_GAP_MS - 1000), fetch)).toEqual({ checked: 0, failed: 0 });
    expect(fake.graphqlCalls()).toHaveLength(1);
    charge(fake, "starter", "month");
    expect(await refreshStaleShopifyBilling(db, new Date(NOW.getTime() + HOUR), fetch)).toEqual({ checked: 1, failed: 0 });
    expect(fake.graphqlCalls()).toHaveLength(2);
  });

  it("the least recently attempted stores go first, so failing stores can't starve the rest", async () => {
    await setStored({ billingAttemptedAt: new Date(NOW.getTime() - HOUR) });
    await otherStore("waiting-store.myshopify.com", { billingCheckedAt: new Date(NOW.getTime() - 30 * HOUR), billingAttemptedAt: new Date(NOW.getTime() - 30 * HOUR) });
    const order: string[] = [];
    const spy: FetchLike = (url, init) => {
      order.push(new URL(url).host);
      return fetch(url, init);
    };
    await refreshStaleShopifyBilling(db, NOW, spy);
    expect(order).toEqual(["waiting-store.myshopify.com", SHOP]);
  });

  it("stops starting checks once its time budget is spent", async () => {
    await otherStore("second-store.myshopify.com");
    await otherStore("third-store.myshopify.com");
    let t = 0;
    const clock = () => {
      const now = t;
      t += 2 * 60_000;
      return now;
    };
    expect(await refreshStaleShopifyBilling(db, NOW, fetch, { budgetMs: 5 * 60_000, clock })).toEqual({ checked: 2, failed: 0 });
  });

  it("counts a failed check and goes on", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await otherStore("never-store.myshopify.com");
    fake.store.graphqlStatuses = [500];
    expect(await refreshStaleShopifyBilling(db, NOW, fetch)).toEqual({ checked: 1, failed: 1 });
  });
});
