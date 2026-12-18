import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, shopifyPlanRemainders, sites, subscriptions } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

const state = vi.hoisted(() => ({ cookie: undefined as string | undefined }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (state.cookie && name === "hui_shopify_store" ? { value: state.cookie } : undefined) }) }));

import { linkStoreFirst, PLAN_LINK_LABEL, planDestination, signedInPlanDestination } from "@/lib/billing/plan-destination";
import { sealStorePass } from "@/lib/connectors/shopify-oauth";

const SHOP = "store-a.myshopify.com";
const INSTALLED = new Date("2026-12-01T00:00:00Z");
const PICKER = { route: "shopify", href: "/dashboard/billing/plan" };
const LINK = { route: "shopify", href: "/shopify/link" };
const PRICING = { route: "stripe", href: "/pricing" };
let db: Db;

const install = (over: Partial<typeof shopifyInstallations.$inferInsert> = {}) =>
  db.insert(shopifyInstallations).values({ shopDomain: SHOP, appId: "app", status: "active", installedAt: INSTALLED, ...over });
async function link(accountId = "acct") {
  const [s] = await db.insert(sites).values({ accountId, url: "https://a.example/", domain: "a.example" }).returning();
  await db.insert(connections).values({ siteId: s.id, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] });
}
const pass = () => { state.cookie = sealStorePass({ shop: SHOP, installedAt: INSTALLED.getTime() }); };
const stripeSub = () => db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "month" });

beforeEach(async () => {
  vi.stubEnv("HUI_MASTER_KEY", Buffer.alloc(32, 7).toString("base64"));
  vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-test-secret-test-secret");
  state.cookie = undefined;
  db = await createTestDb();
});

describe("planDestination", () => {
  it("an account with no store goes to /pricing", async () => {
    expect(await planDestination(db, "acct")).toEqual(PRICING);
  });

  it("an account billed through Shopify, on a remainder, or with a linked store and no Stripe plan goes to the picker", async () => {
    await install();
    await link();
    expect(await planDestination(db, "acct")).toEqual(PICKER);
    await stripeSub();
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "pro", billingInterval: "month" });
    expect(await planDestination(db, "acct")).toEqual(PICKER);
    await db.delete(connections);
    await db.delete(shopifyInstallations);
    expect(await planDestination(db, "acct")).toEqual(PRICING);
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, plan: "pro", interval: "month", endsAt: new Date(Date.now() + 86_400_000) });
    expect(await planDestination(db, "acct")).toEqual(PICKER);
  });

  it("a Stripe subscriber with a linked store stays on the Stripe route", async () => {
    await install();
    await link();
    await stripeSub();
    expect(await planDestination(db, "acct")).toEqual(PRICING);
    pass();
    expect(await signedInPlanDestination(db, "acct")).toEqual(PRICING);
  });
});

describe("signedInPlanDestination", () => {
  it("a store pass alone goes to the link page", async () => {
    await install();
    expect(await signedInPlanDestination(db, "acct")).toEqual(PRICING);
    expect(await linkStoreFirst(db, "acct")).toBe(false);
    pass();
    expect(await signedInPlanDestination(db, "acct")).toEqual(LINK);
    expect(await linkStoreFirst(db, "acct")).toBe(true);
    // The pass plays no part for an account that already has a plan.
    expect(await planDestination(db, "acct")).toEqual(PRICING);
  });

  it("a card subscriber with a store pass is not sent to link the store first", async () => {
    await install();
    pass();
    await stripeSub();
    expect(await signedInPlanDestination(db, "acct")).toEqual(PRICING);
  });

  it("a pass for an unknown or uninstalled store is ignored", async () => {
    pass();
    expect(await signedInPlanDestination(db, "acct")).toEqual(PRICING);
    await install({ status: "uninstalled" });
    expect(await signedInPlanDestination(db, "acct")).toEqual(PRICING);
  });

  it("a pass for a store another account has linked is ignored", async () => {
    await install();
    await link("other");
    pass();
    expect(await signedInPlanDestination(db, "acct")).toEqual(PRICING);
  });

  it("reads the store from this browser's pass; a pass from an earlier installation or a forged one is ignored", async () => {
    await install();
    expect(await signedInPlanDestination(db, "acct")).toEqual(PRICING);
    state.cookie = sealStorePass({ shop: SHOP, installedAt: INSTALLED.getTime() });
    expect(await signedInPlanDestination(db, "acct")).toEqual(LINK);
    state.cookie = sealStorePass({ shop: SHOP, installedAt: INSTALLED.getTime() - 1 });
    expect(await signedInPlanDestination(db, "acct")).toEqual(PRICING);
    state.cookie = SHOP;
    expect(await signedInPlanDestination(db, "acct")).toEqual(PRICING);
  });
});

it("the labels are one set for both routes", () => {
  expect(PLAN_LINK_LABEL).toEqual({ choose: "Choose a plan", see: "See plans", upgrade: "Upgrade to add more" });
});
