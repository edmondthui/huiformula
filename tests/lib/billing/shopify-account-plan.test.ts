import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, shopifyPlanRemainders, sites, user } from "@/lib/db/schema";
import {
  accountShopifyPaidSql,
  byBestPlan,
  getShopifyAccountPlan,
  remainderStoreRemoved,
  shopifyPayingStores,
  type ShopifyPayingStore,
} from "@/lib/billing/shopify-account-plan";
import type { Interval, PlanId } from "@/lib/billing/plans";
import { createTestDb } from "../../helpers/db";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await db.insert(user).values([
    { id: "acct", name: "Acct", email: "acct@x.com", emailVerified: true },
    { id: "other", name: "Other", email: "other@x.com", emailVerified: true },
  ]);
});

async function site(accountId: string, domain: string): Promise<string> {
  const [row] = await db.insert(sites).values({ accountId, url: `https://${domain}/`, domain }).returning();
  return row.id;
}

async function store(
  shopDomain: string,
  opts: {
    /** The stored tier; a string HUI doesn't know is allowed only to test that it reads as Starter. */
    plan?: PlanId | (string & {}) | null;
    billingStatus?: "active" | "none";
    status?: "active" | "error" | "uninstalled";
    installedAt?: Date;
    interval?: Interval | null;
    test?: boolean;
    shopName?: string | null;
  } = {},
) {
  await db.insert(shopifyInstallations).values({
    shopDomain,
    shopName: opts.shopName ?? null,
    appId: "fake",
    status: opts.status ?? "active",
    installedAt: opts.installedAt ?? new Date("2026-01-01T00:00:00Z"),
    billingPlan: (opts.plan === undefined ? "starter" : opts.plan) as PlanId | null,
    billingStatus: opts.billingStatus ?? "active",
    billingInterval: opts.interval === undefined ? "month" : opts.interval,
    billingTest: opts.test ?? false,
  });
}

async function link(siteId: string, shopDomain: string, status: "active" | "error" | "disconnected" = "active") {
  await db.insert(connections).values({ siteId, platform: "shopify", status, shopDomain, secretEnc: "", capabilities: [] });
}

describe("shopifyPayingStores / getShopifyAccountPlan", () => {
  it("no linked store gives null", async () => {
    await site("acct", "a.example");
    await store("hui-dev-test.myshopify.com");
    expect(await getShopifyAccountPlan(db, "acct")).toBeNull();
    expect(await shopifyPayingStores(db, "acct")).toEqual([]);
  });

  it("a linked store without a plan gives null", async () => {
    const s = await site("acct", "a.example");
    await store("hui-dev-test.myshopify.com", { billingStatus: "none", plan: null, interval: null });
    await link(s, "hui-dev-test.myshopify.com");
    expect(await getShopifyAccountPlan(db, "acct")).toBeNull();
  });

  it("one paying store is the billing store", async () => {
    const s = await site("acct", "a.example");
    const installedAt = new Date("2026-03-04T05:06:07Z");
    await store("hui-dev-test.myshopify.com", { plan: "pro", interval: "year", shopName: "Dev Test", installedAt });
    await link(s, "hui-dev-test.myshopify.com");
    expect(await getShopifyAccountPlan(db, "acct")).toEqual({
      billing: {
        source: "store",
        shopDomain: "hui-dev-test.myshopify.com",
        shopName: "Dev Test",
        siteId: s,
        siteDomain: "a.example",
        plan: "pro",
        interval: "year",
        cancelAtPeriodEnd: false,
        test: false,
        installedAt,
        endsAt: null,
      },
      others: [],
      changesTo: null,
    });
  });

  it("the highest tier among paying stores wins", async () => {
    const a = await site("acct", "a.example");
    const b = await site("acct", "b.example");
    await store("hui-dev-test-a.myshopify.com", { plan: "starter", installedAt: new Date("2026-01-01T00:00:00Z") });
    await store("hui-dev-test-b.myshopify.com", { plan: "pro", installedAt: new Date("2026-02-01T00:00:00Z") });
    await link(a, "hui-dev-test-a.myshopify.com");
    await link(b, "hui-dev-test-b.myshopify.com");
    const got = await getShopifyAccountPlan(db, "acct");
    expect(got?.billing).toMatchObject({ shopDomain: "hui-dev-test-b.myshopify.com", plan: "pro", siteId: b });
    expect(got?.others.map((o) => o.shopDomain)).toEqual(["hui-dev-test-a.myshopify.com"]);
  });

  it("equal tiers: the store installed first is the billing store", async () => {
    const a = await site("acct", "a.example");
    const b = await site("acct", "b.example");
    await store("hui-dev-test-a.myshopify.com", { plan: "pro", installedAt: new Date("2026-02-01T00:00:00Z") });
    await store("hui-dev-test-b.myshopify.com", { plan: "pro", installedAt: new Date("2026-01-01T00:00:00Z") });
    await link(a, "hui-dev-test-a.myshopify.com");
    await link(b, "hui-dev-test-b.myshopify.com");
    const got = await getShopifyAccountPlan(db, "acct");
    expect(got?.billing.shopDomain).toBe("hui-dev-test-b.myshopify.com");
    expect(got?.others.map((o) => o.shopDomain)).toEqual(["hui-dev-test-a.myshopify.com"]);
  });

  it("equal tiers and install times: ordered by shop domain", async () => {
    const a = await site("acct", "a.example");
    const b = await site("acct", "b.example");
    await store("hui-dev-test-b.myshopify.com", { plan: "pro" });
    await store("hui-dev-test-a.myshopify.com", { plan: "pro" });
    await link(a, "hui-dev-test-b.myshopify.com");
    await link(b, "hui-dev-test-a.myshopify.com");
    expect((await shopifyPayingStores(db, "acct")).map((s) => s.shopDomain)).toEqual(["hui-dev-test-a.myshopify.com", "hui-dev-test-b.myshopify.com"]);
  });

  it("plans never add up", async () => {
    const a = await site("acct", "a.example");
    const b = await site("acct", "b.example");
    await store("hui-dev-test-a.myshopify.com", { plan: "starter" });
    await store("hui-dev-test-b.myshopify.com", { plan: "starter" });
    await link(a, "hui-dev-test-a.myshopify.com");
    await link(b, "hui-dev-test-b.myshopify.com");
    const got = await getShopifyAccountPlan(db, "acct");
    expect(got?.billing.plan).toBe("starter");
    expect(got?.others).toHaveLength(1);
    expect(got?.others[0].plan).toBe("starter");
  });

  it("an unknown stored tier counts as Starter", async () => {
    const s = await site("acct", "a.example");
    await store("hui-dev-test.myshopify.com", { plan: "mystery-plan" });
    await link(s, "hui-dev-test.myshopify.com");
    expect((await getShopifyAccountPlan(db, "acct"))?.billing.plan).toBe("starter");
  });

  it("a stored tier that is an Object prototype key counts as Starter", async () => {
    const s = await site("acct", "a.example");
    await store("hui-dev-test.myshopify.com", { plan: "constructor" });
    await link(s, "hui-dev-test.myshopify.com");
    expect((await getShopifyAccountPlan(db, "acct"))?.billing.plan).toBe("starter");
  });

  it("an active charge without a stored tier counts as Starter", async () => {
    const s = await site("acct", "a.example");
    await store("hui-dev-test.myshopify.com", { plan: null });
    await link(s, "hui-dev-test.myshopify.com");
    expect((await getShopifyAccountPlan(db, "acct"))?.billing.plan).toBe("starter");
  });

  it("a test charge is marked as one", async () => {
    const s = await site("acct", "a.example");
    await store("hui-dev-test.myshopify.com", { plan: "agency", test: true });
    await link(s, "hui-dev-test.myshopify.com");
    expect((await getShopifyAccountPlan(db, "acct"))?.billing).toMatchObject({ plan: "agency", test: true, cancelAtPeriodEnd: false });
  });

  it("a store in error still pays", async () => {
    const s = await site("acct", "a.example");
    await store("hui-dev-test.myshopify.com", { status: "error", plan: "pro" });
    await link(s, "hui-dev-test.myshopify.com", "error");
    expect((await getShopifyAccountPlan(db, "acct"))?.billing.plan).toBe("pro");
  });

  it("a paying store with a disconnected link gives nothing", async () => {
    const s = await site("acct", "a.example");
    await store("hui-dev-test.myshopify.com", { plan: "agency" });
    await link(s, "hui-dev-test.myshopify.com", "disconnected");
    expect(await getShopifyAccountPlan(db, "acct")).toBeNull();
  });

  it("a paying store linked to another account gives this account nothing", async () => {
    await site("acct", "a.example");
    const theirs = await site("other", "b.example");
    await store("hui-dev-test.myshopify.com", { plan: "agency" });
    await link(theirs, "hui-dev-test.myshopify.com");
    expect(await getShopifyAccountPlan(db, "acct")).toBeNull();
    expect((await getShopifyAccountPlan(db, "other"))?.billing.siteId).toBe(theirs);
  });

  it("an uninstalled store gives nothing", async () => {
    const s = await site("acct", "a.example");
    await store("hui-dev-test.myshopify.com", { status: "uninstalled", billingStatus: "active", plan: "agency" });
    await link(s, "hui-dev-test.myshopify.com");
    expect(await getShopifyAccountPlan(db, "acct")).toBeNull();
  });
});

describe("accountShopifyPaidSql", () => {
  it("accountShopifyPaidSql is true for every site of the account and false for another account's site", async () => {
    const paid = await site("acct", "a.example");
    const sibling = await site("acct", "b.example");
    const theirs = await site("other", "c.example");
    await store("hui-dev-test.myshopify.com", { plan: "pro" });
    await link(paid, "hui-dev-test.myshopify.com");
    const rows = await db.select({ id: sites.id, paid: sql<boolean>`${accountShopifyPaidSql()}` }).from(sites);
    expect(Object.fromEntries(rows.map((r) => [r.id, r.paid]))).toEqual({ [paid]: true, [sibling]: true, [theirs]: false });
  });

  const paidBySite = async () => (await db.select({ id: sites.id, paid: sql<boolean>`${accountShopifyPaidSql()}` }).from(sites)).map((r) => r.paid);

  it("is false when the only link is disconnected", async () => {
    const a = await site("acct", "a.example");
    await store("hui-dev-test.myshopify.com", { plan: "pro" });
    await link(a, "hui-dev-test.myshopify.com", "disconnected");
    expect(await paidBySite()).toEqual([false]);
  });

  it("is false when the linked store has no active charge", async () => {
    const a = await site("acct", "a.example");
    await store("hui-dev-test.myshopify.com", { billingStatus: "none", plan: null });
    await link(a, "hui-dev-test.myshopify.com");
    expect(await paidBySite()).toEqual([false]);
  });

  it("is false when the linked store is uninstalled", async () => {
    const a = await site("acct", "a.example");
    await store("hui-dev-test.myshopify.com", { status: "uninstalled", billingStatus: "active" });
    await link(a, "hui-dev-test.myshopify.com");
    expect(await paidBySite()).toEqual([false]);
  });

  it("is true for a linked store in error", async () => {
    const a = await site("acct", "a.example");
    await store("hui-dev-test.myshopify.com", { status: "error", plan: "pro" });
    await link(a, "hui-dev-test.myshopify.com", "error");
    expect(await paidBySite()).toEqual([true]);
  });
});

describe("plan remainders", () => {
  const SHOP = "hui-dev-test.myshopify.com";
  const NOW = new Date("2026-12-16T12:00:00Z");
  const DAY = 86_400_000;
  const at = (days: number, from = NOW) => new Date(from.getTime() + days * DAY);
  const remainder = (over: Partial<typeof shopifyPlanRemainders.$inferInsert> = {}) =>
    db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: at(20), createdAt: at(-1), ...over });

  it("an unexpired remainder is the account's plan", async () => {
    await site("acct", "a.example");
    await remainder();
    expect(await getShopifyAccountPlan(db, "acct", NOW)).toEqual({
      billing: {
        source: "remainder",
        shopDomain: SHOP,
        shopName: "Dev Test",
        siteId: null,
        siteDomain: null,
        plan: "pro",
        interval: "month",
        cancelAtPeriodEnd: true,
        test: false,
        installedAt: at(-1),
        endsAt: at(20),
      },
      others: [],
      changesTo: null,
    });
  });

  it("an expired remainder gives nothing", async () => {
    await remainder({ endsAt: at(-1) });
    expect(await getShopifyAccountPlan(db, "acct", NOW)).toBeNull();
    await db.delete(shopifyPlanRemainders);
    await remainder({ endsAt: NOW });
    expect(await getShopifyAccountPlan(db, "acct", NOW)).toBeNull();
    expect(await getShopifyAccountPlan(db, "acct", at(-1, NOW))).not.toBeNull();
  });

  it("a live store on the same tier comes before a remainder", async () => {
    const s = await site("acct", "a.example");
    await store("hui-dev-test-b.myshopify.com", { plan: "pro", installedAt: new Date("2026-12-01T00:00:00Z") });
    await link(s, "hui-dev-test-b.myshopify.com");
    // Granted earlier than the store was installed: the live store still comes first.
    await remainder({ createdAt: new Date("2026-01-01T00:00:00Z") });
    const got = await getShopifyAccountPlan(db, "acct", NOW);
    expect(got?.billing).toMatchObject({ source: "store", shopDomain: "hui-dev-test-b.myshopify.com" });
    expect(got?.others).toMatchObject([{ source: "remainder", shopDomain: SHOP }]);
    expect(got?.changesTo).toBeNull();

    // A higher remainder is the plan.
    await db.update(shopifyPlanRemainders).set({ plan: "agency" });
    expect((await getShopifyAccountPlan(db, "acct", NOW))?.billing).toMatchObject({ source: "remainder", plan: "agency" });
  });

  it("byBestPlan orders tier, then live before remainder", () => {
    const e = (source: "store" | "remainder", plan: "starter" | "pro", installedAt: Date): ShopifyPayingStore => ({
      source,
      shopDomain: "x.myshopify.com",
      shopName: null,
      siteId: null,
      siteDomain: null,
      plan,
      interval: "month",
      cancelAtPeriodEnd: source === "remainder",
      test: false,
      installedAt,
      endsAt: null,
    });
    const list = [e("store", "starter", at(-9)), e("remainder", "pro", at(-9)), e("store", "pro", at(0))].sort(byBestPlan);
    expect(list.map((x) => `${x.source}:${x.plan}`)).toEqual(["store:pro", "remainder:pro", "store:starter"]);
  });

  it("a remainder above the same store's live charge reports changesTo with the charge's tier and the remainder's end", async () => {
    const s = await site("acct", "a.example");
    await store(SHOP, { plan: "starter", interval: "month" });
    await link(s, SHOP);
    await remainder({ plan: "pro", interval: "month", endsAt: at(20) });
    const got = await getShopifyAccountPlan(db, "acct", NOW);
    expect(got?.billing).toMatchObject({ source: "remainder", plan: "pro" });
    expect(got?.changesTo).toEqual({ plan: "starter", interval: "month", on: at(20) });

    // Annual to monthly on the same tier: the live store sorts first, and the change still shows.
    await db.update(shopifyInstallations).set({ billingPlan: "pro", billingInterval: "month" });
    await db.update(shopifyPlanRemainders).set({ interval: "year" });
    const same = await getShopifyAccountPlan(db, "acct", NOW);
    expect(same?.billing).toMatchObject({ source: "store", plan: "pro" });
    expect(same?.changesTo).toEqual({ plan: "pro", interval: "month", on: at(20) });

    // Same tier and interval: no change.
    await db.update(shopifyPlanRemainders).set({ interval: "month" });
    expect((await getShopifyAccountPlan(db, "acct", NOW))?.changesTo).toBeNull();
  });

  it("no changesTo for a remainder of another or an uninstalled store", async () => {
    const s = await site("acct", "a.example");
    await store("hui-dev-test-b.myshopify.com", { plan: "starter" });
    await link(s, "hui-dev-test-b.myshopify.com");
    await remainder({ plan: "pro" });
    expect((await getShopifyAccountPlan(db, "acct", NOW))?.changesTo).toBeNull();

    await db.delete(connections);
    await db.delete(shopifyInstallations);
    const t = await site("acct", "t.example");
    await store(SHOP, { status: "uninstalled", plan: "starter" });
    await link(t, SHOP);
    const got = await getShopifyAccountPlan(db, "acct", NOW);
    expect(got?.billing).toMatchObject({ source: "remainder", plan: "pro" });
    expect(got?.changesTo).toBeNull();
  });

  it("accountShopifyPaidSql is true during a remainder and false after it", async () => {
    await site("acct", "a.example");
    await site("other", "c.example");
    const paidBySite = async () => (await db.select({ accountId: sites.accountId, paid: sql<boolean>`${accountShopifyPaidSql()}` }).from(sites)).map((r) => [r.accountId, r.paid]);
    // The SQL compares with the database clock.
    await remainder({ endsAt: new Date(Date.now() + DAY) });
    expect(await paidBySite()).toEqual([
      ["acct", true],
      ["other", false],
    ]);
    await db.update(shopifyPlanRemainders).set({ endsAt: new Date(Date.now() - 1000) });
    expect(await paidBySite()).toEqual([
      ["acct", false],
      ["other", false],
    ]);
  });
  it("a redacted remainder (no store) still counts, and its store reads as removed", async () => {
    const endsAt = new Date(Date.now() + 86_400_000);
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: null, shopName: null, plan: "pro", interval: "month", endsAt });
    expect(await getShopifyAccountPlan(db, "acct")).toMatchObject({ billing: { source: "remainder", shopDomain: "", shopName: null, plan: "pro", endsAt } });
    expect(await remainderStoreRemoved(db, null)).toBe(true);
    expect(await remainderStoreRemoved(db, SHOP)).toBe(true);
    await db.insert(shopifyInstallations).values({ shopDomain: SHOP, appId: "app", status: "error", installedAt: new Date() });
    expect(await remainderStoreRemoved(db, SHOP)).toBe(false);
    await db.update(shopifyInstallations).set({ status: "uninstalled" });
    expect(await remainderStoreRemoved(db, SHOP)).toBe(true);
  });
});
