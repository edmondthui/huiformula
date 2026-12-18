import { randomBytes } from "node:crypto";
import { eq, isNotNull, isNull } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { connections, freeAuditClaims, platformSpendDaily, runs, shopifyInstallations, sites, subscriptions, user as users } from "@/lib/db/schema";
import { addSite, BETA_MAX_SITES, BETA_TOKEN_BUDGET } from "@/lib/dashboard/add-site";
import type { PlanId } from "@/lib/billing/plans";
import { enforceSiteLimit, syncAgencyExtraSites } from "@/lib/billing/site-limit";
import { fakeStripeSubscription } from "../../helpers/fake-stripe";
import { releaseQueuedFreeAudits } from "@/lib/free-audit/release";
import { createTestDb } from "../../helpers/db";
import { fakeShopify } from "../../helpers/fake-shopify";
import { linkShopifyStore, markUninstalled, saveInstallation } from "@/lib/connectors/shopify-installation";
import type { ShopifyTokens } from "@/lib/connectors/shopify-oauth";

const NOW = new Date("2026-12-12T10:00:00Z");
const CAP = 10_000_000;
const user = { id: "u1", email: "beta@example.com", emailVerified: true };
let db: Db;
let enqueue: ReturnType<typeof vi.fn<(runId: string) => Promise<void>>>;

const add = (over: Partial<Parameters<typeof addSite>[0]> = {}) =>
  addSite({ db, user, rawUrl: "https://example.com", now: NOW, dailyTokenCap: CAP, enqueue, ...over });

beforeEach(async () => {
  process.env.HUI_BETA_EMAILS = "beta@example.com";
  db = await createTestDb();
  enqueue = vi.fn(async () => {});
});

describe("addSite (beta)", () => {
  it("starts: site + beta run, budget reserved, enqueued, no claim row", async () => {
    const d = await add();
    expect(d.kind).toBe("started");
    if (d.kind !== "started") return;
    expect(enqueue).toHaveBeenCalledWith(d.runId);
    const [run] = await db.select().from(runs).where(eq(runs.id, d.runId));
    expect(run).toMatchObject({ siteId: d.siteId, type: "audit", mode: "beta", status: "queued", tokenBudget: BETA_TOKEN_BUDGET, spendReserved: true, spendDay: "2026-12-12" });
    const [site] = await db.select().from(sites).where(eq(sites.id, d.siteId));
    expect(site).toMatchObject({ accountId: "u1", domain: "example.com" });
    const [spend] = await db.select().from(platformSpendDaily);
    expect(spend.tokens).toBe(BETA_TOKEN_BUDGET);
    expect(await db.select().from(freeAuditClaims)).toHaveLength(0);
  });

  it("queues when the platform cap is hit, and the hourly release then starts the beta run", async () => {
    const d = await add({ dailyTokenCap: 0 });
    expect(d.kind).toBe("queued");
    if (d.kind !== "queued") return;
    expect(enqueue).not.toHaveBeenCalled();
    const [run] = await db.select().from(runs).where(eq(runs.id, d.runId));
    expect(run.spendReserved).toBe(false);
    const started = await releaseQueuedFreeAudits({ db, now: NOW, dailyTokenCap: BETA_TOKEN_BUDGET, enqueue });
    expect(started).toEqual([d.runId]);
    const [after] = await db.select().from(runs).where(eq(runs.id, d.runId));
    expect(after.spendReserved).toBe(true);
  });

  it("a failed enqueue gives the budget back and leaves the run queued", async () => {
    enqueue.mockRejectedValue(new Error("down"));
    const d = await add();
    expect(d.kind).toBe("queued");
    const [spend] = await db.select().from(platformSpendDaily);
    expect(spend.tokens).toBe(0);
    const [run] = await db.select().from(runs);
    expect(run).toMatchObject({ spendReserved: false, spendDay: null, status: "queued" });
  });

  it("refuses the 11th site with no rows created", async () => {
    for (let i = 0; i < BETA_MAX_SITES; i++) expect((await add({ rawUrl: `site${i}.com` })).kind).toBe("started");
    enqueue.mockClear();
    expect(await add({ rawUrl: "one-too-many.com" })).toEqual({ kind: "denied", reason: "site_limit", limit: BETA_MAX_SITES, billedBy: "stripe" });
    expect(await db.select().from(sites)).toHaveLength(BETA_MAX_SITES);
    expect(await db.select().from(runs)).toHaveLength(BETA_MAX_SITES);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("the site cap counts only this account", async () => {
    for (let i = 0; i < BETA_MAX_SITES; i++) await add({ rawUrl: `site${i}.com` });
    expect((await add({ user: { ...user, id: "u2" }, rawUrl: "site0.com" })).kind).toBe("started");
  });

  it("same domain (any variant) is already_added with the existing site id, no new run", async () => {
    const first = await add();
    if (first.kind !== "started") throw new Error("expected started");
    const again = await add({ rawUrl: "http://www.EXAMPLE.com/about" });
    expect(again).toEqual({ kind: "denied", reason: "already_added", siteId: first.siteId });
    expect(await db.select().from(runs)).toHaveLength(1);
  });

  it("no plan, unverified and invalid urls are denied without rows", async () => {
    expect(await add({ user: { ...user, email: "other@example.com" } })).toEqual({ kind: "denied", reason: "no_plan" });
    expect(await add({ user: { ...user, emailVerified: false } })).toEqual({ kind: "denied", reason: "email_unverified" });
    expect(await add({ rawUrl: "http://localhost" })).toEqual({ kind: "denied", reason: "invalid_url" });
    expect(await db.select().from(sites)).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe("addSite (paid plans)", () => {
  const payer = { id: "p1", email: "payer@example.com", emailVerified: true };
  const subscribe = (plan: PlanId, status = "active") =>
    db.insert(subscriptions).values({ id: "sub_1", accountId: payer.id, status, plan, interval: "month" });
  const seed = (n: number, over: Partial<typeof sites.$inferInsert> = {}) =>
    db.insert(sites).values(Array.from({ length: n }, (_, i) => ({ accountId: payer.id, url: `https://s${i}.com`, domain: `s${i}.com`, ...over })));
  const addAs = (over: Partial<Parameters<typeof addSite>[0]> = {}) => add({ user: payer, rawUrl: "new.com", ...over });
  const siteCount = async () => (await db.select().from(sites).where(eq(sites.accountId, payer.id))).length;

  it("a lapsed subscription is no_plan", async () => {
    await subscribe("pro", "canceled");
    expect(await addAs()).toEqual({ kind: "denied", reason: "no_plan" });
  });

  it("Pro with 5 sites adding a 6th is site_limit (limit 5), no rows", async () => {
    await subscribe("pro");
    await seed(5);
    expect(await addAs()).toEqual({ kind: "denied", reason: "site_limit", limit: 5, billedBy: "stripe" });
    expect(await siteCount()).toBe(5);
    expect(await db.select().from(runs)).toHaveLength(0);
  });

  it("Starter with paused sites is at its limit: paused sites count, so the add is refused", async () => {
    await subscribe("starter");
    await seed(3, { pausedAt: new Date(), createdAt: new Date("2026-01-01T00:00:00Z") });
    expect(await addAs()).toEqual({ kind: "denied", reason: "site_limit", limit: 1, billedBy: "stripe" });
    expect(await siteCount()).toBe(3);
  });

  it("an accepted site is never paused by the next enforceSiteLimit run", async () => {
    await subscribe("pro");
    await seed(4, { createdAt: new Date("2026-01-01T00:00:00Z") });
    const d = await addAs();
    expect(d.kind).toBe("started");
    if (d.kind !== "started") return;
    expect(await enforceSiteLimit(db, payer.id)).toEqual({ paused: [], resumed: [] });
    const [site] = await db.select().from(sites).where(eq(sites.id, d.siteId));
    expect(site.pausedAt).toBeNull();
    // At the limit now: the refusal case, and enforcing again still changes nothing.
    expect(await addAs({ rawUrl: "sixth.com" })).toEqual({ kind: "denied", reason: "site_limit", limit: 5, billedBy: "stripe" });
    expect(await enforceSiteLimit(db, payer.id)).toEqual({ paused: [], resumed: [] });
  });

  it("Agency under 10 adds without confirmation or Stripe", async () => {
    await subscribe("agency");
    await seed(9);
    const sync = vi.fn(async () => {});
    expect((await addAs({ syncExtraSites: sync })).kind).toBe("started");
    expect(sync).not.toHaveBeenCalled();
  });

  it("Stripe Agency still asks to confirm the eleventh site, and creates nothing until it is confirmed", async () => {
    await subscribe("agency");
    await seed(10);
    const sync = vi.fn(async () => {});
    expect(await addAs({ syncExtraSites: sync })).toEqual({ kind: "denied", reason: "confirm_extra_site" });
    expect(await siteCount()).toBe(10);
    expect(await db.select().from(runs)).toHaveLength(0);
    expect(sync).not.toHaveBeenCalled();
  });

  it("Agency at 10 with confirmation creates the site and sets the Stripe extra-site quantity to 1", async () => {
    await subscribe("agency");
    await seed(10);
    const f = fakeStripeSubscription("sub_1", "hui_agency_monthly");
    const d = await addAs({ confirmExtraSite: true, syncExtraSites: (id) => syncAgencyExtraSites(db, id, { stripe: f.stripe }) });
    expect(d.kind).toBe("started");
    expect(await siteCount()).toBe(11);
    expect(f.api.subscriptionItems.create).toHaveBeenCalledWith(expect.objectContaining({ subscription: "sub_1", quantity: 1, proration_behavior: "always_invoice", payment_behavior: "allow_incomplete" }), { timeout: 5_000, maxNetworkRetries: 0 });
    expect(f.extraSites()).toBe(1);
  });

  it("Stripe Agency and Shopify Agency both live: the 12th site (the store's counts) asks to confirm, and Stripe is synced only after confirmation", async () => {
    await subscribe("agency");
    await seed(10);
    // A linked store whose Agency charge is active: the account is billed by Shopify (tie rule), the Stripe limit holds.
    const [storeSite] = await db.insert(sites).values({ accountId: payer.id, url: "https://store.com", domain: "store.com" }).returning();
    await db.insert(shopifyInstallations).values({ shopDomain: "hui-dev-test.myshopify.com", appId: "fake", status: "active", installedAt: new Date(), billingStatus: "active", billingPlan: "agency" });
    await db.insert(connections).values({ siteId: storeSite.id, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    const sync = vi.fn(async () => {});
    expect(await addAs({ syncExtraSites: sync })).toEqual({ kind: "denied", reason: "confirm_extra_site" });
    expect(await siteCount()).toBe(11);
    expect(sync).not.toHaveBeenCalled();
    const d = await addAs({ confirmExtraSite: true, syncExtraSites: sync });
    expect(d.kind).toBe("started");
    expect(await siteCount()).toBe(12);
    expect(sync).toHaveBeenCalledWith(payer.id);
  });

  it("Agency at 11 with an extra-site item updates its quantity to 2", async () => {
    await subscribe("agency");
    await seed(11);
    const f = fakeStripeSubscription("sub_1", "hui_agency_monthly", 1);
    await addAs({ confirmExtraSite: true, syncExtraSites: (id) => syncAgencyExtraSites(db, id, { stripe: f.stripe }) });
    expect(f.api.subscriptionItems.update).toHaveBeenCalledWith("si_extra0", { quantity: 2, proration_behavior: "always_invoice", payment_behavior: "allow_incomplete" }, { timeout: 5_000, maxNetworkRetries: 0 });
  });

  it("two concurrent confirmed adds at 10 end with 12 sites and quantity 2", async () => {
    await subscribe("agency");
    await seed(10);
    const f = fakeStripeSubscription("sub_1", "hui_agency_monthly");
    const syncExtraSites = (id: string) => syncAgencyExtraSites(db, id, { stripe: f.stripe });
    const [a, b] = await Promise.all([
      addAs({ rawUrl: "eleven.com", confirmExtraSite: true, syncExtraSites }),
      addAs({ rawUrl: "twelve.com", confirmExtraSite: true, syncExtraSites }),
    ]);
    expect([a.kind, b.kind]).toEqual(["started", "started"]);
    expect(await siteCount()).toBe(12);
    expect(f.extraSites()).toBe(2);
    expect(f.items.filter((i) => i.price.lookup_key.startsWith("hui_agency_extra_site_"))).toHaveLength(1);
  });

  it("a double-submitted add at 10 makes exactly one 11th site and quantity 1", async () => {
    await subscribe("agency");
    await seed(10);
    const f = fakeStripeSubscription("sub_1", "hui_agency_monthly");
    const syncExtraSites = (id: string) => syncAgencyExtraSites(db, id, { stripe: f.stripe });
    const results = await Promise.all([addAs({ confirmExtraSite: true, syncExtraSites }), addAs({ confirmExtraSite: true, syncExtraSites })]);
    expect(results.map((r) => r.kind).sort()).toEqual(["denied", "started"]);
    expect(await siteCount()).toBe(11);
    expect(f.extraSites()).toBe((await db.select().from(sites).where(isNull(sites.pausedAt))).length - 10);
  });

  it("a Stripe failure keeps the site and logs only the error name", async () => {
    await subscribe("agency");
    await seed(10);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = Object.assign(new Error("secret detail rk_live_x"), { name: "StripeConnectionError" });
    const d = await addAs({ confirmExtraSite: true, syncExtraSites: async () => { throw boom; } });
    expect(d.kind).toBe("started");
    expect(await siteCount()).toBe(11);
    expect(err).toHaveBeenCalledWith(expect.any(String), "StripeConnectionError");
    expect(JSON.stringify(err.mock.calls)).not.toContain("rk_live_x");
    err.mockRestore();
  });

  it("beta accounts at 10 get site_limit, never the paid confirmation", async () => {
    for (let i = 0; i < BETA_MAX_SITES; i++) await add({ rawUrl: `b${i}.com` });
    expect(await add({ rawUrl: "b-extra.com", confirmExtraSite: true })).toEqual({ kind: "denied", reason: "site_limit", limit: BETA_MAX_SITES, billedBy: "stripe" });
  });
});

describe("addSite (via a Shopify store pass)", () => {
  const SHOP = "hui-dev-test.myshopify.com";
  const merchant = { id: "m1", email: "merchant@example.com", emailVerified: true };
  const viaShopify = { shop: SHOP };
  const addVia = (over: Partial<Parameters<typeof addSite>[0]> = {}) =>
    add({ user: merchant, rawUrl: "https://hui-dev-test.com", viaShopify, ...over });

  beforeEach(async () => {
    vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
    const shop = fakeShopify();
    shop.store.shopInfo.primaryHost = "hui-dev-test.com";
    const tokens: ShopifyTokens = {
      accessToken: shop.store.accessToken,
      refreshToken: shop.store.refreshToken,
      scope: shop.store.scope,
      scopes: shop.store.scope.split(","),
      accessExpiresAt: new Date(Date.now() + 3600_000),
      refreshExpiresAt: new Date(Date.now() + 90 * 86400_000),
    };
    const r = await saveInstallation(db, { shop: SHOP, tokens, appId: shop.store.clientId }, shop.fetch);
    expect(r.ok).toBe(true);
    // enforceSiteLimit reads the account from its row.
    await db.insert(users).values([
      { id: merchant.id, name: "M", email: merchant.email, emailVerified: true },
      { id: "p1", name: "P", email: "payer@example.com", emailVerified: true },
    ]);
  });

  it('"new" works for an account with no Stripe plan', async () => {
    // The same account without the store is refused as before.
    expect(await add({ user: merchant, rawUrl: "https://hui-dev-test.com" })).toEqual({ kind: "denied", reason: "no_plan" });
    const d = await addVia();
    expect(d.kind).toBe("added");
    if (d.kind !== "added") return;
    const [site] = await db.select().from(sites).where(eq(sites.id, d.siteId));
    expect(site).toMatchObject({ accountId: "m1", domain: "hui-dev-test.com" });
    // No audit on HUI's own key for an account that pays HUI nothing.
    expect(await db.select().from(runs)).toHaveLength(0);
    expect(await db.select().from(platformSpendDaily)).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("a store's site is added even at the limit, with no audit on HUI's key; enforceSiteLimit then pauses it", async () => {
    const payer = { ...merchant, id: "p1", email: "payer@example.com" };
    await db.insert(subscriptions).values({ id: "sub_1", accountId: payer.id, status: "active", plan: "starter", interval: "month" });
    await db.insert(sites).values({ accountId: payer.id, url: "https://s0.com", domain: "s0.com", createdAt: new Date("2026-01-01T00:00:00Z") });
    expect(await add({ user: payer, rawUrl: "s1.com" })).toEqual({ kind: "denied", reason: "site_limit", limit: 1, billedBy: "stripe" });
    const d = await addVia({ user: payer });
    if (d.kind !== "added") throw new Error(d.kind);
    expect((await db.select().from(sites).where(eq(sites.accountId, payer.id))).length).toBe(2);
    expect(await db.select().from(runs)).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
    expect(await enforceSiteLimit(db, payer.id)).toEqual({ paused: [d.siteId], resumed: [] });
  });

  it("a site linked to a store counts toward the Stripe plan's limit", async () => {
    const payer = { ...merchant, id: "p1", email: "payer@example.com" };
    await db.insert(subscriptions).values({ id: "sub_1", accountId: payer.id, status: "active", plan: "starter", interval: "month" });
    const d = await addVia({ user: payer });
    if (d.kind !== "added") throw new Error(d.kind);
    await db.insert(connections).values({ siteId: d.siteId, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] });
    expect(await add({ user: payer, rawUrl: "s1.com" })).toEqual({ kind: "denied", reason: "site_limit", limit: 1, billedBy: "stripe" });
  });

  describe("an account billed by Shopify", () => {
    /** The merchant's store site, linked, with the store's HUI charge active at `plan`. */
    async function billedByShopify(plan: PlanId): Promise<string> {
      await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: plan, billingInterval: "month" }).where(eq(shopifyInstallations.shopDomain, SHOP));
      const d = await addVia();
      if (d.kind !== "added") throw new Error(d.kind);
      await db.update(sites).set({ createdAt: new Date("2026-01-01T00:00:00Z") }).where(eq(sites.id, d.siteId));
      expect(await linkShopifyStore(db, { accountId: merchant.id, siteId: d.siteId, shop: SHOP })).toEqual({ ok: true });
      return d.siteId;
    }
    const seedMerchant = (n: number) =>
      db.insert(sites).values(Array.from({ length: n }, (_, i) => ({ accountId: merchant.id, url: `https://m${i}.com`, domain: `m${i}.com`, createdAt: new Date(Date.UTC(2026, 1, 1, 0, i)) })));

    it("Agency billed by Shopify refuses an eleventh site and never asks to confirm an extra site", async () => {
      await billedByShopify("agency");
      await seedMerchant(9);
      const sync = vi.fn(async () => {});
      const refused = { kind: "denied", reason: "site_limit", limit: 10, billedBy: "shopify" };
      expect(await add({ user: merchant, rawUrl: "eleven.com", syncExtraSites: sync })).toEqual(refused);
      expect(await add({ user: merchant, rawUrl: "eleven.com", confirmExtraSite: true, syncExtraSites: sync })).toEqual(refused);
      expect((await db.select().from(sites).where(eq(sites.accountId, merchant.id))).length).toBe(10);
      expect(sync).not.toHaveBeenCalled();
    });

    it("Pro billed by Shopify adds a WordPress site as its second site and queues its audit", async () => {
      const storeSite = await billedByShopify("pro");
      enqueue.mockClear();
      const d = await add({ user: merchant, rawUrl: "wordpress-site.com" });
      expect(d).toMatchObject({ kind: "started" });
      if (d.kind !== "started") return;
      const [run] = await db.select().from(runs).where(eq(runs.siteId, d.siteId));
      expect(run).toMatchObject({ type: "audit", mode: "beta", status: "queued" });
      expect(enqueue).toHaveBeenCalledWith(run.id);
      expect((await db.select().from(sites).where(eq(sites.accountId, merchant.id))).map((s) => s.id)).toContain(storeSite);
    });

    it("an eleventh linked store is added paused", async () => {
      await billedByShopify("agency");
      await seedMerchant(9);
      const SHOP_B = "hui-dev-test-b.myshopify.com";
      await db.insert(shopifyInstallations).values({ shopDomain: SHOP_B, shopGid: "gid://shopify/Shop/2", appId: "fake", scopes: "", status: "active", installedAt: new Date(), shopPrimaryHost: "store-b.com" });
      const d = await add({ user: merchant, rawUrl: "https://store-b.com", viaShopify: { shop: SHOP_B } });
      if (d.kind !== "added") throw new Error(d.kind);
      expect(await linkShopifyStore(db, { accountId: merchant.id, siteId: d.siteId, shop: SHOP_B })).toEqual({ ok: true });
      const paused = await db.select({ id: sites.id }).from(sites).where(isNotNull(sites.pausedAt));
      expect(paused.map((p) => p.id)).toEqual([d.siteId]);
      expect((await db.select().from(sites).where(eq(sites.accountId, merchant.id))).length).toBe(11);
    });
  });

  describe("a card-billed Agency account past its included sites (ruling R19)", () => {
    const syncExtraSites = vi.fn(async () => {});
    beforeEach(async () => {
      syncExtraSites.mockClear();
      await db.insert(subscriptions).values({ id: "sub_m", accountId: merchant.id, status: "active", plan: "agency", interval: "month" });
      await db.insert(sites).values(Array.from({ length: 10 }, (_, i) => ({ accountId: merchant.id, url: `https://s${i}.com`, domain: `s${i}.com` })));
    });

    it("the store's site is an extra site: nothing is added until the owner confirms its price", async () => {
      expect(await addVia({ syncExtraSites })).toEqual({ kind: "denied", reason: "confirm_extra_site" });
      expect(await db.select().from(sites)).toHaveLength(10);
      expect((await addVia({ syncExtraSites, confirmExtraSite: true })).kind).toBe("added");
      expect(syncExtraSites).toHaveBeenCalledExactlyOnceWith(merchant.id);
    });

    it("within the included sites nothing is asked or charged", async () => {
      await db.delete(sites).where(eq(sites.domain, "s0.com"));
      expect((await addVia({ syncExtraSites })).kind).toBe("added");
      expect(syncExtraSites).not.toHaveBeenCalled();
    });
  });

  it("a beta account adding its store's domain gets no audit on HUI's key either", async () => {
    const d = await addVia({ user });
    expect(d.kind).toBe("added");
    expect(await db.select().from(runs)).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("still dedupes by domain, and needs a verified email", async () => {
    const first = await addVia();
    expect(first.kind).toBe("added");
    if (first.kind !== "added") return;
    expect(await addVia({ rawUrl: "https://www.hui-dev-test.com/" })).toEqual({ kind: "denied", reason: "already_added", siteId: first.siteId });
    expect(await addVia({ user: { ...merchant, id: "m2", emailVerified: false } })).toEqual({ kind: "denied", reason: "email_unverified" });
  });

  it("only the store's own domain, and only while the store is installed", async () => {
    expect(await addVia({ rawUrl: "https://someone-elses.example" })).toEqual({ kind: "denied", reason: "invalid_url" });
    expect(await addVia({ viaShopify: { shop: "another-store.myshopify.com" } })).toEqual({ kind: "denied", reason: "invalid_url" });
    expect(await addVia({ rawUrl: `https://${SHOP}` })).toMatchObject({ kind: "added" });
    await markUninstalled(db, SHOP, new Date(Date.now() + 1000));
    expect(await addVia()).toEqual({ kind: "denied", reason: "invalid_url" });
    expect((await db.select().from(sites)).map((s) => s.domain)).toEqual([SHOP]);
  });
});
