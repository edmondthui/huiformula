import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, shopifyPlanRemainders, sites, subscriptions } from "@/lib/db/schema";
import { planRoute } from "@/lib/billing/plan-route";
import { createTestDb } from "../../helpers/db";

const SHOP_A = "store-a.myshopify.com";
const SHOP_B = "store-b.myshopify.com";
let db: Db;

async function site(domain: string, accountId = "acct"): Promise<string> {
  const [row] = await db.insert(sites).values({ accountId, url: `https://${domain}/`, domain }).returning();
  return row.id;
}

async function install(shopDomain: string, over: Partial<typeof shopifyInstallations.$inferInsert> = {}): Promise<void> {
  await db.insert(shopifyInstallations).values({
    shopDomain,
    shopName: shopDomain.split(".")[0]!,
    appId: "app",
    status: "active",
    installedAt: new Date("2026-12-01T00:00:00Z"),
    ...over,
  });
}

async function link(siteId: string, shopDomain: string, createdAt: Date, status: "active" | "disconnected" = "active"): Promise<void> {
  await db.insert(connections).values({ siteId, platform: "shopify", status, shopDomain, secretEnc: "", capabilities: [], createdAt });
}

const stripeSub = () => db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "month" });

beforeEach(async () => {
  db = await createTestDb();
});

describe("planRoute", () => {
  it("no store: Stripe", async () => {
    await site("plain.example");
    expect(await planRoute(db, "acct")).toEqual({ via: "stripe" });
    expect(await planRoute(db, "acct", { move: true })).toEqual({ via: "stripe" });
  });

  it("a linked store and no Stripe plan: Shopify", async () => {
    await install(SHOP_B);
    await install(SHOP_A);
    // B linked first, so it is listed first whatever the domain order.
    await link(await site("b.example"), SHOP_B, new Date("2026-12-02T00:00:00Z"));
    await link(await site("a.example"), SHOP_A, new Date("2026-12-03T00:00:00Z"));
    expect(await planRoute(db, "acct")).toEqual({
      via: "shopify",
      stores: [
        { shopDomain: SHOP_B, shopName: "store-b" },
        { shopDomain: SHOP_A, shopName: "store-a" },
      ],
      billingShop: null,
      hasStripe: false,
    });
  });

  it("an account billed through Shopify: Shopify with its billing store", async () => {
    await install(SHOP_A);
    await install(SHOP_B, { billingStatus: "active", billingPlan: "pro", billingInterval: "month" });
    await link(await site("a.example"), SHOP_A, new Date("2026-12-02T00:00:00Z"));
    await link(await site("b.example"), SHOP_B, new Date("2026-12-03T00:00:00Z"));
    await stripeSub();
    const route = await planRoute(db, "acct");
    expect(route).toMatchObject({ via: "shopify", billingShop: SHOP_B, hasStripe: true });
    expect(route.via === "shopify" && route.stores.map((s) => s.shopDomain)).toEqual([SHOP_A, SHOP_B]);
  });

  it("a Stripe subscriber with a linked store: Stripe, and Shopify when moving", async () => {
    await install(SHOP_A);
    await link(await site("a.example"), SHOP_A, new Date("2026-12-02T00:00:00Z"));
    await stripeSub();
    expect(await planRoute(db, "acct")).toEqual({ via: "stripe" });
    expect(await planRoute(db, "acct", { move: true })).toEqual({
      via: "shopify",
      stores: [{ shopDomain: SHOP_A, shopName: "store-a" }],
      billingShop: null,
      hasStripe: true,
    });
  });

  it("an uninstalled or unlinked store does not count", async () => {
    await install(SHOP_A, { status: "uninstalled", billingStatus: "active", billingPlan: "agency", billingInterval: "year" });
    await install(SHOP_B);
    await link(await site("a.example"), SHOP_A, new Date("2026-12-02T00:00:00Z"));
    await link(await site("b.example"), SHOP_B, new Date("2026-12-03T00:00:00Z"), "disconnected");
    // Another account's live link to an installed store gives this account nothing either.
    await install("store-c.myshopify.com");
    await link(await site("c.example", "other"), "store-c.myshopify.com", new Date("2026-12-03T00:00:00Z"));
    expect(await planRoute(db, "acct")).toEqual({ via: "stripe" });
    expect(await planRoute(db, "acct", { move: true })).toEqual({ via: "stripe" });
  });
  it("an account on a remainder is on the Shopify route; its store is the billing store while still installed and linked, else none", async () => {
    await stripeSub();
    const endsAt = new Date(Date.now() + 20 * 86_400_000);
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP_A, plan: "agency", interval: "month", endsAt });
    // No installed store at all (HUI was removed): Shopify, nothing to bill in.
    expect(await planRoute(db, "acct")).toEqual({ via: "shopify", stores: [], billingShop: null, hasStripe: true });
    // Cancelled in HUI: the store still has HUI and is linked.
    await install(SHOP_A);
    await link(await site("a.example"), SHOP_A, new Date("2026-12-02T00:00:00Z"));
    expect(await planRoute(db, "acct")).toMatchObject({ via: "shopify", billingShop: SHOP_A });
    // Uninstalled: not the billing store any more.
    await db.update(shopifyInstallations).set({ status: "uninstalled" });
    expect(await planRoute(db, "acct")).toMatchObject({ via: "shopify", stores: [], billingShop: null });
  });
});
