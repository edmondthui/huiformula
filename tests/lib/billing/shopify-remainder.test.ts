import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, shopifyPlanRemainders, sites, subscriptions, user } from "@/lib/db/schema";
import { getAccountEntitlementById } from "@/lib/billing/entitlement";
import {
  clearRemaindersBelow,
  grantRemainder,
  redactRemainders,
  REMAINDER_MAX_MS,
  remainderFromStored,
  sweepEndedRemainders,
} from "@/lib/billing/shopify-remainder";
import { linkShopifyStore, markUninstalled } from "@/lib/connectors/shopify-installation";
import { createTestDb } from "../../helpers/db";

const SHOP = "hui-dev-test.myshopify.com";
const NOW = new Date("2026-12-16T12:00:00Z");
const DAY = 86_400_000;
const at = (days: number) => new Date(NOW.getTime() + days * DAY);

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
});

describe("remainderFromStored", () => {
  const row = { billingStatus: "active", billingPlan: "pro", billingInterval: "month" as const, billingPeriodEnd: at(20), billingTest: false, billingBillsFrom: null };

  it("a charge Shopify hasn't billed yet leaves nothing; once billed it does", () => {
    expect(remainderFromStored({ ...row, billingBillsFrom: at(5) }, NOW)).toBeNull();
    expect(remainderFromStored({ ...row, billingBillsFrom: at(5) }, at(5))).toMatchObject({ plan: "pro" });
  });

  it("a test charge leaves nothing", () => {
    expect(remainderFromStored({ ...row, billingTest: true }, NOW)).toBeNull();
  });

  it("an active known tier with an end ahead leaves that tier to that end", () => {
    expect(remainderFromStored(row, NOW)).toEqual({ plan: "pro", interval: "month", endsAt: at(20) });
    expect(remainderFromStored({ ...row, billingInterval: null }, NOW)).toEqual({ plan: "pro", interval: null, endsAt: at(20) });
  });

  it("guards the status", () => {
    expect(remainderFromStored({ ...row, billingStatus: "none" }, NOW)).toBeNull();
  });

  it("guards the tier", () => {
    expect(remainderFromStored({ ...row, billingPlan: null }, NOW)).toBeNull();
    expect(remainderFromStored({ ...row, billingPlan: "growth" }, NOW)).toBeNull();
    expect(remainderFromStored({ ...row, billingPlan: "__proto__" }, NOW)).toBeNull();
  });

  it("guards the end: none, now or past, or more than 366 days ahead", () => {
    expect(remainderFromStored({ ...row, billingPeriodEnd: null }, NOW)).toBeNull();
    expect(remainderFromStored({ ...row, billingPeriodEnd: NOW }, NOW)).toBeNull();
    expect(remainderFromStored({ ...row, billingPeriodEnd: at(-1) }, NOW)).toBeNull();
    expect(remainderFromStored({ ...row, billingPeriodEnd: new Date(NOW.getTime() + REMAINDER_MAX_MS) }, NOW)).not.toBeNull();
    expect(remainderFromStored({ ...row, billingPeriodEnd: new Date(NOW.getTime() + REMAINDER_MAX_MS + 1) }, NOW)).toBeNull();
    expect(REMAINDER_MAX_MS).toBe(366 * DAY);
  });
});

describe("grantRemainder", () => {
  const grant = (plan: "starter" | "pro" | "agency", endsAt: Date, now = NOW, shopDomain = SHOP) =>
    grantRemainder(db, { accountId: "acct", shopDomain, shopName: "Dev Test", plan, interval: "month", endsAt }, now);
  const rows = () => db.select().from(shopifyPlanRemainders);

  it("grantRemainder keeps a better unexpired row and replaces a worse or ended one", async () => {
    await grant("pro", at(20));
    expect(await rows()).toMatchObject([{ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: at(20) }]);

    // A worse one leaves the better unexpired row as it is.
    await grant("starter", at(30));
    expect(await rows()).toMatchObject([{ plan: "pro", endsAt: at(20) }]);

    // A better one replaces it.
    await grant("agency", at(25));
    expect(await rows()).toMatchObject([{ plan: "agency", endsAt: at(25) }]);
    // On the same tier the first one stands: the live charge waits for it, so nothing after it was paid.
    for (const end of [at(40), at(24)]) {
      await grant("agency", end);
      expect(await rows()).toMatchObject([{ plan: "agency", endsAt: at(25) }]);
    }

    // Once the better row has ended, a worse one replaces it.
    await grant("starter", at(60), at(41));
    expect(await rows()).toMatchObject([{ plan: "starter", endsAt: at(60) }]);

    // Another store of the account is its own row.
    await grant("pro", at(10), NOW, "hui-dev-test-b.myshopify.com");
    expect(await rows()).toHaveLength(2);
  });

  it("clearRemaindersBelow deletes only that account's rows below the new charge", async () => {
    const other = { accountId: "other", shopDomain: SHOP, plan: "pro" as const, interval: "month" as const, endsAt: at(20) };
    await grant("pro", at(20));
    await grant("agency", at(20), NOW, "hui-dev-test-b.myshopify.com");
    await db.insert(shopifyPlanRemainders).values(other);
    // At the same level, or below: the paid time stays.
    expect(await clearRemaindersBelow(db, "acct", { plan: "pro", interval: "month" })).toBe(false);
    expect(await clearRemaindersBelow(db, "acct", { plan: "starter", interval: "year" })).toBe(false);
    expect(await rows()).toHaveLength(3);
    // Annual is above monthly on the same tier.
    expect(await clearRemaindersBelow(db, "acct", { plan: "pro", interval: "year" })).toBe(true);
    expect((await rows()).map((x) => [x.accountId, x.plan]).sort()).toEqual([["acct", "agency"], ["other", "pro"]]);
  });
});

describe("remainders after an uninstall, a relink, the sweep and shop/redact", () => {
  const SHOP_B = "hui-dev-test-b.myshopify.com";
  /** Real time: the site limit reads the entitlement at the database's clock. */
  let now: Date;
  let made = 0;
  const later = (days: number) => new Date(now.getTime() + days * DAY);
  const rows = () => db.select().from(shopifyPlanRemainders);
  const pausedDomains = async (accountId: string) =>
    (await db.select({ domain: sites.domain, pausedAt: sites.pausedAt }).from(sites).where(eq(sites.accountId, accountId)))
      .filter((s) => s.pausedAt !== null)
      .map((s) => s.domain)
      .sort();

  async function account(id: string) {
    await db.insert(user).values({ id, name: id, email: `${id}@x.com`, emailVerified: true });
  }
  async function addSite(accountId: string, domain: string): Promise<string> {
    const createdAt = new Date(Date.UTC(2026, 0, 1) + made++ * 60_000);
    const [row] = await db.insert(sites).values({ accountId, url: `https://${domain}/`, domain, createdAt }).returning();
    return row.id;
  }
  async function store(shopDomain: string, over: Partial<typeof shopifyInstallations.$inferInsert> = {}) {
    await db.insert(shopifyInstallations).values({
      shopDomain,
      shopName: "Dev Test",
      shopPrimaryHost: shopDomain === SHOP ? "store.example" : "store-b.example",
      appId: "fake",
      scopes: "write_products,write_content,write_files",
      status: "active",
      installedAt: new Date(now.getTime() - 30 * DAY),
      billingStatus: "active",
      billingPlan: "pro",
      billingInterval: "month",
      billingPeriodEnd: later(20),
      billingSubscriptionId: "gid://shopify/AppSubscription/1",
      ...over,
    });
  }
  async function link(siteId: string, shopDomain: string) {
    await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain, secretEnc: "", capabilities: [] });
  }

  beforeEach(async () => {
    now = new Date();
    made = 0;
    await account("acct");
    await account("other");
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uninstall of a paying store with a future cycle end gives a remainder; no stored end, or a store that was not paying gives none", async () => {
    const id = await addSite("acct", "store.example");
    await store(SHOP);
    await link(id, SHOP);
    expect(await markUninstalled(db, SHOP, now, { now })).toBe(true);
    expect(await rows()).toMatchObject([{ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: later(20) }]);
    expect(await getAccountEntitlementById(db, "acct", now)).toMatchObject({ source: "shopify", plan: "pro" });

    for (const over of [{ billingPeriodEnd: null }, { billingStatus: "none" as const, billingPlan: null }]) {
      await db.delete(shopifyPlanRemainders);
      await db.delete(connections);
      await db.delete(shopifyInstallations);
      await store(SHOP, over);
      await link(id, SHOP);
      expect(await markUninstalled(db, SHOP, now, { now })).toBe(true);
      expect(await rows()).toEqual([]);
    }
  });

  it("linking the store to another account deletes the first account's remainder and re-applies its site limit", async () => {
    // acct: card Starter, kept on Pro by a remainder for the store it no longer has linked.
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "starter", interval: "month" });
    await addSite("acct", "a.example");
    await addSite("acct", "b.example");
    await addSite("acct", "c.example");
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: later(20) });
    // The store is installed again and linked by another account.
    await store(SHOP, { billingStatus: "none", billingPlan: null });
    const theirs = await addSite("other", "store.example");
    expect(await linkShopifyStore(db, { accountId: "other", siteId: theirs, shop: SHOP })).toEqual({ ok: true });
    expect(await rows()).toEqual([]);
    expect(await pausedDomains("acct")).toEqual(["b.example", "c.example"]);
    expect(await db.select().from(sites).where(eq(sites.accountId, "acct"))).toHaveLength(3);
  });

  it("relinking by the same account keeps its own remainder", async () => {
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: later(20) });
    await store(SHOP, { billingStatus: "none", billingPlan: null });
    const mine = await addSite("acct", "store.example");
    expect(await linkShopifyStore(db, { accountId: "acct", siteId: mine, shop: SHOP })).toEqual({ ok: true });
    expect(await rows()).toMatchObject([{ accountId: "acct", plan: "pro" }]);
  });

  it("the sweep deletes ended remainders and re-applies the site limit", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "starter", interval: "month" });
    await addSite("acct", "a.example");
    await addSite("acct", "b.example");
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: new Date(now.getTime() - 1000) });
    expect(await sweepEndedRemainders(db, now)).toEqual({ ended: 1, failed: 0 });
    expect(await rows()).toEqual([]);
    expect(await pausedDomains("acct")).toEqual(["b.example"]);
  });

  it("when a downgrade's remainder ends the account drops to the active lower charge and its newest sites pause", async () => {
    const id = await addSite("acct", "store.example");
    await addSite("acct", "b.example");
    await addSite("acct", "c.example");
    await store(SHOP, { billingPlan: "starter" });
    await link(id, SHOP);
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: new Date(now.getTime() - 1000) });
    await sweepEndedRemainders(db, now);
    expect(await getAccountEntitlementById(db, "acct", now)).toMatchObject({ source: "shopify", plan: "starter", siteLimit: 1 });
    expect(await pausedDomains("acct")).toEqual(["b.example", "c.example"]);
    expect(await db.select().from(sites)).toHaveLength(3);
  });

  it("a remainder that has not ended is left alone", async () => {
    await addSite("acct", "a.example");
    await addSite("acct", "b.example");
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: later(1) });
    expect(await sweepEndedRemainders(db, now)).toEqual({ ended: 0, failed: 0 });
    expect(await rows()).toHaveLength(1);
    expect(await pausedDomains("acct")).toEqual([]);
  });

  it("one failing account does not stop the sweep", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const id of ["bad", "acct"]) {
      if (id === "bad") await account("bad");
      await db.insert(subscriptions).values({ id: `sub_${id}`, accountId: id, status: "active", plan: "starter", interval: "month" });
      await addSite(id, `${id}-1.example`);
      await addSite(id, `${id}-2.example`);
      await db.insert(shopifyPlanRemainders).values({ accountId: id, shopDomain: `${id}.myshopify.com`, plan: "pro", interval: "month", endsAt: new Date(now.getTime() - 1000) });
    }
    // Pausing the bad account's sites fails.
    await db.execute(`create or replace function fail_pause() returns trigger as $$ begin if new.account_id = 'bad' then raise exception 'boom'; end if; return new; end $$ language plpgsql`);
    await db.execute(`create trigger fail_pause before update on sites for each row execute function fail_pause()`);
    expect(await sweepEndedRemainders(db, now)).toEqual({ ended: 1, failed: 1 });
    // The failed account's ended row stays for the next run (it grants nothing).
    expect((await rows()).map((r) => r.accountId)).toEqual(["bad"]);
    expect(await pausedDomains("acct")).toEqual(["acct-2.example"]);
    expect(console.error).toHaveBeenCalledWith(expect.not.stringContaining("bad"));
  });

  it("redact blanks the store and keeps the tier and end date", async () => {
    await db.insert(shopifyPlanRemainders).values([
      { accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "agency", interval: "year", endsAt: later(200) },
      { accountId: "other", shopDomain: SHOP_B, shopName: "B", plan: "pro", interval: "month", endsAt: later(10) },
    ]);
    await redactRemainders(db, SHOP);
    expect(await db.select().from(shopifyPlanRemainders).where(eq(shopifyPlanRemainders.accountId, "acct"))).toMatchObject([
      { shopDomain: null, shopName: null, plan: "agency", interval: "year", endsAt: later(200) },
    ]);
    expect(await db.select().from(shopifyPlanRemainders).where(eq(shopifyPlanRemainders.accountId, "other"))).toMatchObject([{ shopDomain: SHOP_B, shopName: "B" }]);
    expect(await getAccountEntitlementById(db, "acct", now)).toMatchObject({ source: "shopify", plan: "agency", billedBy: { shopDomain: "", shopName: null, removed: true, endsAt: later(200) } });
  });

  it("two redacted remainders of one account do not collide", async () => {
    await db.insert(shopifyPlanRemainders).values([
      { accountId: "acct", shopDomain: SHOP, plan: "pro", interval: "month", endsAt: later(10) },
      { accountId: "acct", shopDomain: SHOP_B, plan: "starter", interval: "month", endsAt: later(5) },
    ]);
    await redactRemainders(db, SHOP);
    await redactRemainders(db, SHOP_B);
    expect((await rows()).map((r) => r.shopDomain)).toEqual([null, null]);
    // A later grant for the same store is its own row: a redacted row is never upserted.
    await grantRemainder(db, { accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "starter", interval: "month", endsAt: later(3) }, now);
    expect(await rows()).toHaveLength(3);
  });
});
