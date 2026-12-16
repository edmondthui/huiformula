import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, sites, user } from "@/lib/db/schema";
import { accountShopifyPaidSql, getShopifyAccountPlan, shopifyPayingStores } from "@/lib/billing/shopify-account-plan";
import type { Interval } from "@/lib/billing/plans";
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
    plan?: string | null;
    billingStatus?: "active" | "none";
    status?: "active" | "error" | "uninstalled";
    installedAt?: Date;
    interval?: Interval | null;
    cancelAtPeriodEnd?: boolean;
    shopName?: string | null;
  } = {},
) {
  await db.insert(shopifyInstallations).values({
    shopDomain,
    shopName: opts.shopName ?? null,
    appId: "fake",
    status: opts.status ?? "active",
    installedAt: opts.installedAt ?? new Date("2026-01-01T00:00:00Z"),
    billingPlan: opts.plan === undefined ? "starter" : opts.plan,
    billingStatus: opts.billingStatus ?? "active",
    billingInterval: opts.interval === undefined ? "month" : opts.interval,
    billingCancelAtPeriodEnd: opts.cancelAtPeriodEnd ?? false,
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
    await store("hui-dev-test.myshopify.com", { plan: "pro", interval: "year", shopName: "Dev Test", installedAt, cancelAtPeriodEnd: true });
    await link(s, "hui-dev-test.myshopify.com");
    expect(await getShopifyAccountPlan(db, "acct")).toEqual({
      billing: {
        shopDomain: "hui-dev-test.myshopify.com",
        shopName: "Dev Test",
        siteId: s,
        siteDomain: "a.example",
        plan: "pro",
        interval: "year",
        cancelAtPeriodEnd: true,
        installedAt,
      },
      others: [],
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

  it("an unknown handle counts as Starter", async () => {
    const s = await site("acct", "a.example");
    await store("hui-dev-test.myshopify.com", { plan: "mystery-plan" });
    await link(s, "hui-dev-test.myshopify.com");
    expect((await getShopifyAccountPlan(db, "acct"))?.billing.plan).toBe("starter");
  });

  it("the internal plan counts as Agency", async () => {
    const s = await site("acct", "a.example");
    await store("hui-dev-test.myshopify.com", { plan: "internal" });
    await link(s, "hui-dev-test.myshopify.com");
    expect((await getShopifyAccountPlan(db, "acct"))?.billing.plan).toBe("agency");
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

  it("is false when the only links are disconnected, without a plan, or to an uninstalled store", async () => {
    const a = await site("acct", "a.example");
    const b = await site("acct", "b.example");
    const c = await site("acct", "c.example");
    await store("hui-dev-test-a.myshopify.com", { plan: "pro" });
    await store("hui-dev-test-b.myshopify.com", { billingStatus: "none" });
    await store("hui-dev-test-c.myshopify.com", { status: "uninstalled", billingStatus: "active" });
    await link(a, "hui-dev-test-a.myshopify.com", "disconnected");
    await link(b, "hui-dev-test-b.myshopify.com");
    await link(c, "hui-dev-test-c.myshopify.com");
    const rows = await db.select({ id: sites.id, paid: sql<boolean>`${accountShopifyPaidSql()}` }).from(sites);
    expect(rows.every((r) => r.paid === false)).toBe(true);
  });
});
