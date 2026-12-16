import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, sites, subscriptions, user } from "@/lib/db/schema";
import { isSiteEntitled } from "@/lib/daily/entitlement";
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

async function addSite(accountId: string, dailyEnabled: boolean, pausedAt: Date | null = null) {
  const [s] = await db.insert(sites).values({ accountId, url: "https://e.com", domain: "e.com", dailyEnabled, pausedAt }).returning();
  return s.id;
}

describe("isSiteEntitled", () => {
  it("daily enabled + beta owner is entitled", async () => {
    expect(await isSiteEntitled(db, await addSite("beta", true))).toBe(true);
  });
  it("daily enabled + non-beta owner is not entitled", async () => {
    expect(await isSiteEntitled(db, await addSite("plain", true))).toBe(false);
  });
  it("daily disabled + beta owner is not entitled", async () => {
    expect(await isSiteEntitled(db, await addSite("beta", false))).toBe(false);
  });
  it("daily enabled + unverified beta email is not entitled", async () => {
    expect(await isSiteEntitled(db, await addSite("unv", true))).toBe(false);
  });
  it("unknown site is not entitled", async () => {
    expect(await isSiteEntitled(db, "00000000-0000-0000-0000-000000000000")).toBe(false);
  });
  it("paused site is not entitled even when daily is on and the owner has access", async () => {
    expect(await isSiteEntitled(db, await addSite("beta", true, new Date()))).toBe(false);
  });
  it("a site whose store has an active Shopify plan is entitled; paused or daily off is not", async () => {
    await db.insert(shopifyInstallations).values({ shopDomain: "hui-dev-test.myshopify.com", appId: "id", status: "active", installedAt: new Date(), billingStatus: "none" });
    const siteId = await addSite("plain", true);
    await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    expect(await isSiteEntitled(db, siteId)).toBe(false);
    await db.update(shopifyInstallations).set({ billingStatus: "active" });
    expect(await isSiteEntitled(db, siteId)).toBe(true);
    // An uninstalled store pays for nothing, whatever its billing status says.
    await db.update(shopifyInstallations).set({ status: "uninstalled" });
    expect(await isSiteEntitled(db, siteId)).toBe(false);
    await db.update(shopifyInstallations).set({ status: "active" });
    await db.update(sites).set({ pausedAt: new Date() });
    expect(await isSiteEntitled(db, siteId)).toBe(false);
    await db.update(sites).set({ pausedAt: null, dailyEnabled: false });
    expect(await isSiteEntitled(db, siteId)).toBe(false);
  });
  it("a WordPress site runs daily on a plan billed by Shopify", async () => {
    await db.insert(shopifyInstallations).values({ shopDomain: "hui-dev-test.myshopify.com", appId: "id", status: "active", installedAt: new Date(), billingStatus: "active", billingPlan: "pro" });
    const storeSite = await addSite("plain", false);
    await db.insert(connections).values({ siteId: storeSite, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    const wpSite = await addSite("plain", true);
    await db.insert(connections).values({ siteId: wpSite, platform: "wordpress", status: "active", secretEnc: "", capabilities: [] });
    expect(await isSiteEntitled(db, wpSite)).toBe(true);
    // Another account's site is not covered.
    expect(await isSiteEntitled(db, await addSite("unv", true))).toBe(false);
  });
  it("no site runs when the store's plan is none", async () => {
    await db.insert(shopifyInstallations).values({ shopDomain: "hui-dev-test.myshopify.com", appId: "id", status: "active", installedAt: new Date(), billingStatus: "none" });
    const storeSite = await addSite("plain", true);
    await db.insert(connections).values({ siteId: storeSite, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    const other = await addSite("plain", true);
    expect(await isSiteEntitled(db, storeSite)).toBe(false);
    expect(await isSiteEntitled(db, other)).toBe(false);
  });
  it("active Starter owner's unpaused site with daily on is entitled", async () => {
    await db.insert(subscriptions).values({ id: "s1", accountId: "plain", status: "active", plan: "starter", interval: "month" });
    expect(await isSiteEntitled(db, await addSite("plain", true))).toBe(true);
  });
  it("canceled subscription on a non-beta owner is not entitled", async () => {
    await db.insert(subscriptions).values({ id: "s1", accountId: "plain", status: "canceled", plan: "pro", interval: "month" });
    expect(await isSiteEntitled(db, await addSite("plain", true))).toBe(false);
  });
  it("past_due and trialing owners are entitled", async () => {
    await db.insert(subscriptions).values({ id: "s1", accountId: "plain", status: "past_due", plan: "pro", interval: "month" });
    expect(await isSiteEntitled(db, await addSite("plain", true))).toBe(true);
  });
  it("runs a single query", async () => {
    const id = await addSite("beta", true);
    const seen: string[] = [];
    const counting = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "select") return (...a: unknown[]) => (seen.push("select"), (target.select as (...x: unknown[]) => unknown)(...a));
        if (prop === "execute") return (...a: unknown[]) => (seen.push("execute"), (target.execute as (...x: unknown[]) => unknown)(...a));
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(await isSiteEntitled(counting, id)).toBe(true);
    expect(seen).toEqual(["select"]);
  });
});
