import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAccountEntitlementById } from "@/lib/billing/entitlement";
import { refreshShopifyBilling } from "@/lib/billing/shopify-billing";
import { getConnectionSummary } from "@/lib/connectors/connections";
import { connectorForSite } from "@/lib/connectors/registry";
import { SHOPIFY_TYPES } from "@/lib/connectors/shopify";
import {
  installationWorks,
  linkOptions,
  linkShopifyStore,
  markUninstalled,
  refreshShopifyConnection,
  saveInstallation,
  scopesMissingMessage,
  STORE_LINKED_ELSEWHERE_MESSAGE,
  STORE_TAKEN_MESSAGE,
  UNINSTALLED_MESSAGE,
  unlinkShopifyStore,
  WORDPRESS_FIRST_MESSAGE,
  wrongStoreMessage,
} from "@/lib/connectors/shopify-installation";
import type { ShopifyTokens } from "@/lib/connectors/shopify-oauth";
import { decryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { connections, runs, shopifyInstallations, shopifyPlanRemainders, siteSettings, sites, subscriptions, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";
import { fakeShopify, type FakeShopify } from "../../helpers/fake-shopify";

const SHOP = "hui-dev-test.myshopify.com";
const HOUR = 3600_000;
const DAY = 24 * HOUR;

let db: Db;
let shop: FakeShopify;
let now: Date;
/** acc1's site on the store's primary domain (stored with `www.`, which must not matter). */
let siteId: string;
/** acc1's site on another domain. */
let otherSiteId: string;

const tokens = (over: Partial<ShopifyTokens> = {}): ShopifyTokens => ({
  accessToken: shop.store.accessToken,
  refreshToken: shop.store.refreshToken,
  scope: shop.store.scope,
  scopes: shop.store.scope.split(","),
  accessExpiresAt: new Date(now.getTime() + HOUR),
  refreshExpiresAt: new Date(now.getTime() + 90 * DAY),
  ...over,
});

const save = (over: Partial<ShopifyTokens> = {}) =>
  saveInstallation(db, { shop: SHOP, tokens: tokens(over), appId: shop.store.clientId }, shop.fetch, now);

const installation = async () => (await db.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, SHOP)))[0];
const connectionOf = async (id: string) => (await db.select().from(connections).where(eq(connections.siteId, id)))[0];

/** Sites created in call order, one minute apart, so "the newest site" (which the site limit pauses) is never a uuid tie. */
let sitesMade = 0;
async function addSite(accountId: string, domain: string): Promise<string> {
  const createdAt = new Date(Date.UTC(2026, 0, 1) + sitesMade++ * 60_000);
  const [s] = await db.insert(sites).values({ accountId, url: `https://${domain}/`, domain, createdAt }).returning();
  return s.id;
}

beforeEach(async () => {
  vi.unstubAllEnvs();
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  db = await createTestDb();
  shop = fakeShopify();
  vi.stubEnv("SHOPIFY_CLIENT_ID", shop.store.clientId);
  vi.stubEnv("SHOPIFY_CLIENT_SECRET", shop.store.clientSecret);
  now = new Date();
  sitesMade = 0;
  siteId = await addSite("acc1", "www.hui-dev-test.example");
  otherSiteId = await addSite("acc1", "other.example");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("saveInstallation", () => {
  it("saves an installation with both tokens encrypted, before any site exists", async () => {
    await db.delete(sites);
    expect(await save()).toEqual({ ok: true, installedAt: now });
    const row = await installation();
    expect(row).toMatchObject({
      status: "active",
      appId: shop.store.clientId,
      scopes: "write_products,write_content,write_files",
      shopGid: "gid://shopify/Shop/1",
      shopName: "HUI Dev Test",
      shopPrimaryHost: "hui-dev-test.example",
      installedAt: now,
      uninstalledAt: null,
      lastError: null,
      tokenExpiresAt: new Date(now.getTime() + HOUR),
      refreshExpiresAt: new Date(now.getTime() + 90 * DAY),
      billingStatus: "none",
    });
    expect(row.accessEnc).not.toContain(shop.store.accessToken);
    expect(row.refreshEnc).not.toContain(shop.store.refreshToken);
    expect(decryptSecret(row.accessEnc, SECRET_CONTEXT.shopifyAccessToken(SHOP))).toBe(shop.store.accessToken);
    expect(decryptSecret(row.refreshEnc!, SECRET_CONTEXT.shopifyRefreshToken(SHOP))).toBe(shop.store.refreshToken);
    // One query, with the new token itself.
    expect(shop.calls).toHaveLength(1);
    expect(shop.calls[0]).toMatchObject({ kind: "graphql", operation: "HuiShopIdentity", token: shop.store.accessToken });
    expect(shop.calls[0].document).not.toMatch(/customer|order|comment/i);
  });

  it("refuses a grant missing write_files and stores nothing", async () => {
    const res = await save({ scope: "write_products,write_content", scopes: ["write_products", "write_content"] });
    expect(res).toEqual({ ok: false, error: scopesMissingMessage });
    expect(await installation()).toBeUndefined();
    expect(shop.calls).toHaveLength(0);
  });

  it("refuses when the store says it is another shop", async () => {
    shop.store.shopInfo.myshopifyDomain = "someone-else.myshopify.com";
    const res = await save();
    expect(res.ok).toBe(false);
    expect(await installation()).toBeUndefined();
  });

  it("refuses when Shopify can't be read, with no token in the error", async () => {
    shop.store.graphqlStatuses.push(503);
    const res = await save();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).not.toContain(shop.store.accessToken);
      expect(res.error).not.toContain(shop.store.refreshToken);
    }
    expect(await installation()).toBeUndefined();
  });

  it("a reinstall keeps the stored plan answer but makes the next check ask the Admin API at once", async () => {
    // A reinstall (maybe after a lost uninstall webhook) keeps the last answer until the next
    // check; with no check or attempt time left, that check goes out at once, whatever its maxAge.
    await save();
    const earlier = new Date(now.getTime() - HOUR);
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "pro", billingCheckedAt: earlier, billingAttemptedAt: earlier });
    await save();
    expect(await installation()).toMatchObject({ status: "active", billingStatus: "active", billingPlan: "pro", billingCheckedAt: null, billingAttemptedAt: null });

    const before = shop.billingCalls("HuiAppSubscriptions").length;
    expect(await refreshShopifyBilling(db, SHOP, { fetch: shop.fetch, now, maxAgeMs: 6 * HOUR })).toBe("none");
    expect(shop.billingCalls("HuiAppSubscriptions")).toHaveLength(before + 1);
    expect(await installation()).toMatchObject({ billingStatus: "none", billingPlan: null, billingCheckedAt: now });
  });
});

describe("linkOptions", () => {
  it("is null without an active installation", async () => {
    expect(await linkOptions(db, "acc1", SHOP)).toBeNull();
    await save();
    await db.update(shopifyInstallations).set({ status: "uninstalled" });
    expect(await linkOptions(db, "acc1", SHOP)).toBeNull();
  });

  it("offers the account's site whose domain is the store's primary domain", async () => {
    await addSite("acc2", "hui-dev-test.example");
    await save();
    expect(await linkOptions(db, "acc1", SHOP)).toEqual({
      store: { shopDomain: SHOP, name: "HUI Dev Test", primaryHost: "hui-dev-test.example", installedAt: now },
      linkedSiteId: null,
      takenByAnotherAccount: false,
      matchingSites: [{ id: siteId, domain: "www.hui-dev-test.example" }],
      newSiteDomain: null,
    });
  });

  it("offers a site on the myshopify address too", async () => {
    const myshopify = await addSite("acc1", SHOP);
    await save();
    const ids = (await linkOptions(db, "acc1", SHOP))!.matchingSites.map((s) => s.id).sort();
    expect(ids).toEqual([siteId, myshopify].sort());
  });

  it("keeps an internationalised primary domain in its ASCII (xn--) form", async () => {
    shop.store.shopInfo.primaryHost = "Brand-Nëw.example.";
    await save();
    expect((await linkOptions(db, "acc1", SHOP))?.newSiteDomain).toBe("xn--brand-nw-z1a.example");
  });

  it("offers a new site when none matches", async () => {
    shop.store.shopInfo.primaryHost = "brand-new.example";
    await save();
    const options = await linkOptions(db, "acc1", SHOP);
    expect(options?.matchingSites).toEqual([]);
    expect(options?.newSiteDomain).toBe("brand-new.example");
  });
});

describe("linkShopifyStore", () => {
  beforeEach(async () => {
    await save();
  });

  it("links the store and the summary holds no token", async () => {
    expect(await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP })).toEqual({ ok: true });
    const conn = await connectionOf(siteId);
    expect(conn).toMatchObject({
      platform: "shopify",
      status: "active",
      shopDomain: SHOP,
      secretEnc: "",
      wpUrl: "",
      wpUser: "",
      pluginVersion: null,
      seoPlugin: null,
      lastError: null,
      capabilities: SHOPIFY_TYPES,
    });
    expect(conn.connectedAt).toBeInstanceOf(Date);
    expect(conn.lastCheckedAt).toBeInstanceOf(Date);
    const summary = await getConnectionSummary(db, siteId);
    expect(summary).toEqual({
      platform: "shopify",
      status: "active",
      shopDomain: SHOP,
      shopName: "HUI Dev Test",
      capabilities: SHOPIFY_TYPES,
      lastCheckedAt: conn.lastCheckedAt,
      lastError: null,
      note: null,
      plan: { state: "none", tier: null, interval: null, billingShopName: null, test: false },
      storefrontPasswordSaved: false,
    });
    const text = JSON.stringify(summary);
    const row = await installation();
    for (const secret of [shop.store.accessToken, shop.store.refreshToken, row.accessEnc, row.refreshEnc!]) {
      expect(text).not.toContain(secret);
    }
    expect((await linkOptions(db, "acc1", SHOP))?.linkedSiteId).toBe(siteId);
  });

  it("refuses a site the account doesn't own", async () => {
    const theirs = await addSite("acc2", "hui-dev-test.example");
    const res = await linkShopifyStore(db, { accountId: "acc1", siteId: theirs, shop: SHOP });
    expect(res.ok).toBe(false);
    expect(await connectionOf(theirs)).toBeUndefined();
  });

  it("refuses a store whose primary domain is another site", async () => {
    expect(await linkShopifyStore(db, { accountId: "acc1", siteId: otherSiteId, shop: SHOP })).toEqual({
      ok: false,
      error: wrongStoreMessage("hui-dev-test.example"),
    });
    expect(await connectionOf(otherSiteId)).toBeUndefined();
  });

  it("refuses a store already linked to another account", async () => {
    const theirs = await addSite("acc2", "hui-dev-test.example");
    expect(await linkShopifyStore(db, { accountId: "acc2", siteId: theirs, shop: SHOP })).toEqual({ ok: true });
    expect(await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP })).toEqual({ ok: false, error: STORE_TAKEN_MESSAGE });
    expect(await connectionOf(siteId)).toBeUndefined();
    expect((await linkOptions(db, "acc1", SHOP))?.takenByAnotherAccount).toBe(true);
    expect((await linkOptions(db, "acc1", SHOP))?.linkedSiteId).toBeNull();
  });

  it("refuses a second site of the same account", async () => {
    const second = await addSite("acc1", "hui-dev-test.example");
    expect(await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP })).toEqual({ ok: true });
    expect(await linkShopifyStore(db, { accountId: "acc1", siteId: second, shop: SHOP })).toEqual({
      ok: false,
      error: STORE_LINKED_ELSEWHERE_MESSAGE,
    });
    expect(await connectionOf(second)).toBeUndefined();
  });

  /** Runs `before` just before the transaction holding linkShopifyStore's connection upsert opens. */
  function landBeforeUpsert(before: (insert: typeof db.insert) => Promise<unknown>) {
    const realTransaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce((async (...args: Parameters<typeof realTransaction>) => {
      await before(db.insert.bind(db) as typeof db.insert);
      return realTransaction(...args);
    }) as typeof db.transaction);
  }

  it("a competing link that lands between the check and the write gets the right copy", async () => {
    const theirs = await addSite("acc2", "hui-dev-test.example");
    landBeforeUpsert((realInsert) =>
      realInsert(connections).values({ siteId: theirs, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] }),
    );
    expect(await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP })).toEqual({ ok: false, error: STORE_TAKEN_MESSAGE });
    expect(await connectionOf(siteId)).toBeUndefined();
  });

  it("a WordPress connection made in another tab between the check and the write is kept", async () => {
    landBeforeUpsert((realInsert) =>
      realInsert(connections).values({
        siteId, platform: "wordpress", status: "active", wpUrl: "https://hui-dev-test.example", wpUser: "hui", secretEnc: "enc", capabilities: ["seo_title"],
      }),
    );
    expect(await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP })).toEqual({ ok: false, error: WORDPRESS_FIRST_MESSAGE });
    expect(await connectionOf(siteId)).toMatchObject({ platform: "wordpress", status: "active", secretEnc: "enc", shopDomain: null });
  });

  it("refuses a site with an active WordPress connection", async () => {
    await db.insert(connections).values({
      siteId,
      platform: "wordpress",
      status: "active",
      wpUrl: "https://hui-dev-test.example",
      wpUser: "hui",
      secretEnc: "enc",
      capabilities: ["seo_title"],
    });
    expect(await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP })).toEqual({ ok: false, error: WORDPRESS_FIRST_MESSAGE });
    expect(await connectionOf(siteId)).toMatchObject({ platform: "wordpress", status: "active", secretEnc: "enc" });
  });

  it("links a site whose WordPress connection was disconnected", async () => {
    await db.insert(connections).values({ siteId, platform: "wordpress", status: "disconnected", wpUrl: "https://x", wpUser: "hui", secretEnc: "", capabilities: [] });
    expect(await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP })).toEqual({ ok: true });
    expect(await connectionOf(siteId)).toMatchObject({ platform: "shopify", status: "active", wpUrl: "", wpUser: "" });
  });

  it("refuses a store without an active installation", async () => {
    await db.update(shopifyInstallations).set({ status: "error" });
    const res = await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP });
    expect(res.ok).toBe(false);
    expect(await connectionOf(siteId)).toBeUndefined();
  });

  it("unlink keeps the installation and cuts auto types to none", async () => {
    await db.insert(siteSettings).values({ siteId, autoTypes: ["seo_title", "meta_description"] });
    await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP });
    const autoTypes = async () => (await db.select().from(siteSettings).where(eq(siteSettings.siteId, siteId)))[0].autoTypes;
    expect(await autoTypes()).toEqual(["seo_title", "meta_description"]);
    const before = await installation();
    await unlinkShopifyStore(db, siteId);
    expect(await connectionOf(siteId)).toMatchObject({ status: "disconnected", capabilities: [], lastError: null, shopDomain: SHOP });
    expect(await autoTypes()).toEqual([]);
    expect(await installation()).toEqual(before);
    expect((await connectorForSite(db, siteId, shop.fetch)).platform).toBe("manual");
    // Linking again works: nothing else holds the store.
    expect(await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP })).toEqual({ ok: true });
  });
});

describe("uninstall and reinstall", () => {
  beforeEach(async () => {
    await save();
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "pro" });
    await db.insert(siteSettings).values({ siteId, autoTypes: ["seo_title"] });
    await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP });
  });

  it("uninstall wipes both tokens, clears the plan and disconnects the site", async () => {
    const at = new Date(now.getTime() + DAY);
    await markUninstalled(db, SHOP, at);
    expect(await installation()).toMatchObject({
      status: "uninstalled",
      accessEnc: "",
      refreshEnc: null,
      tokenExpiresAt: null,
      refreshExpiresAt: null,
      billingStatus: "none",
      billingPlan: null,
      uninstalledAt: at,
    });
    expect(await connectionOf(siteId)).toMatchObject({ status: "disconnected", capabilities: [], lastError: UNINSTALLED_MESSAGE });
    expect((await db.select().from(siteSettings))[0].autoTypes).toEqual([]);
    expect((await connectorForSite(db, siteId, shop.fetch)).platform).toBe("manual");
    // A second delivery changes nothing.
    await markUninstalled(db, SHOP, new Date(at.getTime() + HOUR));
    expect((await installation()).uninstalledAt).toEqual(at);
  });

  it("a removal dated before the current install changes nothing", async () => {
    const before = await installation();
    await markUninstalled(db, SHOP, new Date(now.getTime() - HOUR));
    expect(await installation()).toEqual(before);
    expect(await connectionOf(siteId)).toMatchObject({ status: "active" });
  });

  it("a reinstall committed before the uninstall takes the row lock is untouched", async () => {
    // markUninstalled reads the installation `for update`, so a reinstall's upsert lands wholly
    // before or wholly after it. Before: the uninstall (dated earlier) changes nothing.
    const at = new Date(now.getTime() + DAY);
    now = new Date(now.getTime() + 2 * DAY);
    expect((await save()).ok).toBe(true);
    expect(await markUninstalled(db, SHOP, at)).toBe(false);
    const row = await installation();
    expect(row).toMatchObject({ status: "active", installedAt: now, uninstalledAt: null, billingStatus: "active", billingCheckedAt: null });
    expect(decryptSecret(row.accessEnc, SECRET_CONTEXT.shopifyAccessToken(SHOP))).toBe(shop.store.accessToken);
    expect(await connectionOf(siteId)).toMatchObject({ status: "active", lastError: null });
  });

  it("reinstalling does not reactivate the old link without a store pass", async () => {
    await markUninstalled(db, SHOP, new Date(now.getTime() + DAY));
    now = new Date(now.getTime() + 2 * DAY);
    expect(await save()).toEqual({ ok: true, installedAt: now });
    expect((await installation()).status).toBe("active");
    expect(await connectionOf(siteId)).toMatchObject({ status: "disconnected", capabilities: [], lastError: UNINSTALLED_MESSAGE });
    expect((await connectorForSite(db, siteId, shop.fetch)).platform).toBe("manual");
    const options = await linkOptions(db, "acc1", SHOP);
    expect(options?.linkedSiteId).toBeNull();
    expect(options?.store.installedAt).toEqual(now);
    // Relinking (Task 8's link page, with a fresh store pass) puts it back.
    expect(await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP })).toEqual({ ok: true });
    expect(await connectionOf(siteId)).toMatchObject({ status: "active", lastError: null });
  });

  it("a reinstall puts back a link broken by a rejected token (the app was never removed)", async () => {
    await db.update(shopifyInstallations).set({ status: "error", lastError: "x" });
    await db.update(connections).set({ status: "error", lastError: "x", capabilities: [] });
    expect((await save()).ok).toBe(true);
    expect(await connectionOf(siteId)).toMatchObject({ status: "active", lastError: null, capabilities: SHOPIFY_TYPES });
  });
});

describe("connectorForSite for a Shopify site", () => {
  beforeEach(async () => {
    await save();
    shop.addObject({ type: "product", id: 42, handle: "bear" });
  });

  it("connectorForSite gives the shopify connector only when connection and installation are both active", async () => {
    expect((await connectorForSite(db, siteId, shop.fetch)).platform).toBe("manual");
    await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP });
    const c = await connectorForSite(db, siteId, shop.fetch);
    expect(c.platform).toBe("shopify");
    expect(await c.resolve("https://hui-dev-test.example/products/bear")).toMatchObject({ objectType: "product", objectId: 42 });
    expect(shop.graphqlCalls().at(-1)?.token).toBe(shop.store.accessToken);

    await db.update(shopifyInstallations).set({ status: "error" });
    expect((await connectorForSite(db, siteId, shop.fetch)).platform).toBe("manual");
    await db.update(shopifyInstallations).set({ status: "active" });
    await db.update(connections).set({ status: "error" });
    expect((await connectorForSite(db, siteId, shop.fetch)).platform).toBe("manual");
  });
});

describe("installationWorks and refreshShopifyConnection", () => {
  beforeEach(async () => {
    await save();
  });

  it("works while the token works, with the installation's time", async () => {
    expect(await installationWorks(db, SHOP, shop.fetch)).toEqual({ works: true, installedAt: now });
    expect(shop.graphqlCalls().at(-1)?.operation).toBe("HuiShopCheck");
    expect(await installationWorks(db, "nobody.myshopify.com", shop.fetch)).toEqual({ works: false, installedAt: null });
  });

  it("a rejected token doesn't work and marks the installation", async () => {
    shop.expireAccessToken();
    shop.store.rejectTokenRequests = true;
    expect((await installationWorks(db, SHOP, shop.fetch)).works).toBe(false);
    expect((await installation()).status).toBe("error");
  });

  it("a Shopify hiccup still counts as working", async () => {
    shop.store.graphqlStatuses.push(503);
    expect((await installationWorks(db, SHOP, shop.fetch)).works).toBe(true);
    expect((await installation()).status).toBe("active");
  });

  it("an uninstalled store doesn't work and nothing is asked", async () => {
    await markUninstalled(db, SHOP, new Date());
    const calls = shop.calls.length;
    expect((await installationWorks(db, SHOP, shop.fetch)).works).toBe(false);
    expect(shop.calls.length).toBe(calls);
  });

  it("a refreshed connection picks up a changed primary domain", async () => {
    await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP });
    await db.update(connections).set({ lastCheckedAt: null });
    shop.store.shopInfo.primaryHost = "www.hui-dev-test.example";
    shop.store.shopInfo.name = "HUI Dev Test Renamed";
    const checkedAt = new Date(now.getTime() + 1000);
    await refreshShopifyConnection(db, siteId, shop.fetch, checkedAt);
    expect(shop.graphqlCalls().at(-1)?.operation).toBe("HuiShopRefresh");
    expect(await installation()).toMatchObject({ shopPrimaryHost: "www.hui-dev-test.example", shopName: "HUI Dev Test Renamed" });
    expect((await connectionOf(siteId)).lastCheckedAt).toEqual(checkedAt);
  });

  it("a site linked to WordPress while the check runs is left as it is", async () => {
    await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP });
    const wordpress = {
      platform: "wordpress" as const,
      status: "active" as const,
      shopDomain: null,
      wpUrl: "https://hui-dev-test.example",
      wpUser: "hui",
      secretEnc: "enc",
      capabilities: ["seo_title" as const],
      lastCheckedAt: null,
    };
    const racing: typeof shop.fetch = async (url, init) => {
      if (url.includes("/graphql.json")) await db.update(connections).set(wordpress).where(eq(connections.siteId, siteId));
      return shop.fetch(url, init);
    };
    await refreshShopifyConnection(db, siteId, racing, now);
    expect(await connectionOf(siteId)).toMatchObject(wordpress);
  });

  it("a transient error leaves the installation and the connection as they were", async () => {
    await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP });
    await db.update(connections).set({ lastCheckedAt: null });
    const before = await installation();
    shop.store.shopInfo.primaryHost = "changed.example";
    shop.store.graphqlStatuses.push(503);
    await refreshShopifyConnection(db, siteId, shop.fetch);
    expect(await installation()).toEqual(before);
    expect(await connectionOf(siteId)).toMatchObject({ status: "active", lastCheckedAt: null });
  });
});

describe("the site limit and the first audit follow the link", () => {
  const pausedIds = async () => (await db.select({ id: sites.id, pausedAt: sites.pausedAt }).from(sites)).filter((s) => s.pausedAt !== null).map((s) => s.id);

  beforeEach(async () => {
    await save();
    // A Stripe Starter account: one site in the Stripe count.
    await db.insert(user).values({ id: "acc1", name: "A", email: "a@x.com", emailVerified: true });
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acc1", status: "active", plan: "starter", interval: "month" });
  });

  it("a linked store's site counts: linking applies the limit, and unlinking keeps it", async () => {
    expect(await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP })).toEqual({ ok: true });
    // Starter covers one site: the store's (the oldest) stays, the newer one pauses.
    expect(await pausedIds()).toEqual([otherSiteId]);
    await unlinkShopifyStore(db, siteId);
    expect(await pausedIds()).toEqual([otherSiteId]);
  });

  it("an uninstall re-applies the site limit: the store's plan no longer covers the account", async () => {
    // The store pays Pro: the account's plan is Pro, both sites run.
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "pro" });
    await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP });
    expect(await pausedIds()).toEqual([]);
    await markUninstalled(db, SHOP, new Date(now.getTime() + DAY));
    // Back on Stripe Starter: the newest site pauses.
    expect(await pausedIds()).toEqual([otherSiteId]);
  });

  it("disconnecting the billing store in Settings leaves no remainder and falls back to the other paying store, else Stripe, else none", async () => {
    const SHOP_B = "hui-dev-test-b.myshopify.com";
    const end = new Date(now.getTime() + 20 * DAY);
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "pro", billingInterval: "month", billingPeriodEnd: end });
    await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP });
    // A second store paying Starter, on the account's other site.
    await db.insert(shopifyInstallations).values({ shopDomain: SHOP_B, appId: "fake", status: "active", installedAt: now, billingStatus: "active", billingPlan: "starter", billingInterval: "month", billingPeriodEnd: end });
    await db.insert(connections).values({ siteId: otherSiteId, platform: "shopify", status: "active", shopDomain: SHOP_B, secretEnc: "", capabilities: [] });
    expect(await getAccountEntitlementById(db, "acc1")).toMatchObject({ source: "shopify", plan: "pro" });

    await unlinkShopifyStore(db, siteId);
    expect(await db.select().from(shopifyPlanRemainders)).toEqual([]);
    expect(await getAccountEntitlementById(db, "acc1")).toMatchObject({ source: "shopify", plan: "starter", billedBy: { shopDomain: SHOP_B } });
    await unlinkShopifyStore(db, otherSiteId);
    expect(await getAccountEntitlementById(db, "acc1")).toMatchObject({ source: "subscription", plan: "starter" });
    await db.delete(subscriptions);
    expect((await getAccountEntitlementById(db, "acc1")).source).toBe("none");
    expect(await db.select().from(shopifyPlanRemainders)).toEqual([]);
  });

  it("linking applies the limit oldest first: a paused oldest site resumes and the newer one pauses", async () => {
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP });
    // The store's site is the oldest, so the Starter limit keeps it and pauses the newer one.
    expect(await pausedIds()).toEqual([otherSiteId]);
  });

  it("a store that chose its plan before linking gets its site's first audit at link time", async () => {
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "starter" });
    await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP });
    const made = await db.select().from(runs).where(eq(runs.siteId, siteId));
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ type: "audit", mode: "beta", status: "queued" });
    // Exactly once: unlinking and linking again starts nothing more.
    await unlinkShopifyStore(db, siteId);
    await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP });
    expect(await db.select().from(runs).where(eq(runs.siteId, siteId))).toHaveLength(1);
  });

  it("a store without a plan, on an account without one, gets no audit at link time", async () => {
    await db.delete(subscriptions);
    await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP });
    expect(await db.select().from(runs)).toHaveLength(0);
  });
});
