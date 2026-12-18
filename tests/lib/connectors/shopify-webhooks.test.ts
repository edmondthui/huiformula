import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notConnectedItemMessage } from "@/lib/connectors/platform-copy";
import { connectorForSite } from "@/lib/connectors/registry";
import { linkShopifyStore, saveInstallation, UNINSTALLED_MESSAGE } from "@/lib/connectors/shopify-installation";
import { handleShopifyWebhook, type ShopifyDelivery } from "@/lib/connectors/shopify-webhooks";
import { decryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import type { Db } from "@/lib/db/client";
import {
  articles,
  articleTopics,
  changeItems,
  connections,
  shopifyInstallations,
  shopifyCreatedCharges,
  shopifyPlanRemainders,
  shopifyWebhookEvents,
  siteSettings,
  sites,
  subscriptions,
  user,
} from "@/lib/db/schema";
import { applyItem } from "@/lib/queue/apply";
import type { ChangeTarget } from "@/lib/queue/types";
import { createTestDb } from "../../helpers/db";
import { fakeShopify, type FakeShopify } from "../../helpers/fake-shopify";

const SHOP = "hui-dev-test.myshopify.com";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** When the store was installed. */
const INSTALLED = new Date("2026-12-16T10:00:00Z");
/** HUI's clock when a delivery is handled. */
const NOW = new Date("2026-12-16T12:00:00Z");
const mugTarget: ChangeTarget = { url: "https://hui-dev-test.example/products/mug", objectType: "product", objectId: 5 };

let db: Db;
let shop: FakeShopify;
/** acc1's site on the store's primary domain, linked to the store. */
let siteId: string;
/** acc1's other site: over a Starter plan's limit once the store's site is back in the Stripe count. */
let otherSiteId: string;
let seq = 0;

const delivery = (over: Partial<ShopifyDelivery> = {}): ShopifyDelivery => ({
  id: `b7a1c0de-0000-4000-8000-${String(++seq).padStart(12, "0")}`,
  topic: "app/uninstalled",
  shop: SHOP,
  triggeredAt: null,
  ...over,
});
const handle = (d: ShopifyDelivery, now = NOW) => handleShopifyWebhook(db, d, { fetch: shop.fetch, now });

const installation = async (s = SHOP) => (await db.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, s)))[0];
const connectionOf = async (id: string) => (await db.select().from(connections).where(eq(connections.siteId, id)))[0];
const pausedIds = async () => (await db.select({ id: sites.id, pausedAt: sites.pausedAt }).from(sites)).filter((s) => s.pausedAt !== null).map((s) => s.id);
const accessToken = async () => decryptSecret((await installation()).accessEnc, SECRET_CONTEXT.shopifyAccessToken(SHOP));

/** Sites get distinct creation times, so "the newest site" (which the site limit pauses) is never a tie. */
async function addSite(accountId: string, domain: string, createdAt: Date): Promise<string> {
  const [s] = await db.insert(sites).values({ accountId, url: `https://${domain}/`, domain, createdAt }).returning();
  return s.id;
}

async function install(at: Date) {
  const res = await saveInstallation(
    db,
    {
      shop: SHOP,
      appId: shop.store.clientId,
      tokens: {
        accessToken: shop.store.accessToken,
        refreshToken: shop.store.refreshToken,
        scope: shop.store.scope,
        scopes: shop.store.scope.split(","),
        accessExpiresAt: new Date(at.getTime() + HOUR),
        refreshExpiresAt: new Date(at.getTime() + 90 * 24 * HOUR),
      },
    },
    shop.fetch,
    at,
  );
  expect(res.ok).toBe(true);
}

async function addItem(mode: "shopify" | "manual", status: "pending" | "approved" = "pending", targetKey = "product:5"): Promise<string> {
  const [row] = await db
    .insert(changeItems)
    .values({ siteId, type: "seo_title", target: mugTarget, targetKey, currentValue: "Old title", proposedValue: "Mugs that keep coffee hot", reason: "Too short.", mode, status, approvedBy: status === "approved" ? "acc1" : null, approvedAt: status === "approved" ? INSTALLED : null })
    .returning({ id: changeItems.id });
  return row.id;
}

beforeEach(async () => {
  vi.unstubAllEnvs();
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("SHOPIFY_APP_HANDLE", "hui-seo");
  db = await createTestDb();
  shop = fakeShopify();
  vi.stubEnv("SHOPIFY_CLIENT_ID", shop.store.clientId);
  vi.stubEnv("SHOPIFY_CLIENT_SECRET", shop.store.clientSecret);
  // A Stripe Starter account: one site in the Stripe count.
  await db.insert(user).values({ id: "acc1", name: "A", email: "a@x.com", emailVerified: true });
  await db.insert(subscriptions).values({ id: "sub_1", accountId: "acc1", status: "active", plan: "starter", interval: "month" });
  siteId = await addSite("acc1", "hui-dev-test.example", new Date(INSTALLED.getTime() - 2 * HOUR));
  otherSiteId = await addSite("acc1", "other.example", new Date(INSTALLED.getTime() - HOUR));
  await install(INSTALLED);
  await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "starter" });
  await db.insert(siteSettings).values({ siteId, autoTypes: ["seo_title"] });
  expect(await linkShopifyStore(db, { accountId: "acc1", siteId, shop: SHOP })).toEqual({ ok: true });
  shop.calls.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("app/uninstalled", () => {
  it("uninstall wipes tokens and disconnects", async () => {
    // Every site counts: the Starter plan (Stripe and the store's, same tier) covers one site, so the newest is paused.
    expect(await pausedIds()).toEqual([otherSiteId]);
    const triggeredAt = new Date(NOW.getTime() - 5 * MINUTE);
    expect(await handle(delivery({ triggeredAt }))).toBe("handled");
    expect(await installation()).toMatchObject({
      status: "uninstalled",
      accessEnc: "",
      refreshEnc: null,
      billingStatus: "none",
      billingPlan: null,
      // Shopify's trigger time, not HUI's clock.
      uninstalledAt: triggeredAt,
    });
    expect(await connectionOf(siteId)).toMatchObject({ status: "disconnected", capabilities: [], lastError: UNINSTALLED_MESSAGE });
    expect((await db.select().from(siteSettings).where(eq(siteSettings.siteId, siteId)))[0].autoTypes).toEqual([]);
    // The site limit is applied again: still Starter (Stripe), still the newest site paused.
    expect(await pausedIds()).toEqual([otherSiteId]);
    // Nothing was sent to the store.
    expect(shop.calls).toEqual([]);
  });

  it("uninstall of a store never linked to a site still wipes its tokens", async () => {
    const OTHER = "hui-other-test.myshopify.com";
    await db.insert(shopifyInstallations).values({ shopDomain: OTHER, appId: shop.store.clientId, status: "active", accessEnc: "sealed-access", refreshEnc: "sealed-refresh", installedAt: INSTALLED, billingStatus: "active" });
    // No trigger time: HUI's clock dates the removal.
    expect(await handle(delivery({ shop: OTHER }))).toBe("handled");
    expect(await installation(OTHER)).toMatchObject({ status: "uninstalled", accessEnc: "", refreshEnc: null, billingStatus: "none", uninstalledAt: NOW });
    // The linked store is untouched.
    expect(await installation()).toMatchObject({ status: "active" });
    expect(await connectionOf(siteId)).toMatchObject({ status: "active" });
  });

  it("duplicate delivery is acknowledged once", async () => {
    const d = delivery({ triggeredAt: new Date(NOW.getTime() - MINUTE) });
    expect(await handle(d)).toBe("handled");
    const first = await installation();
    expect(await handle(d, new Date(NOW.getTime() + HOUR))).toBe("duplicate");
    expect(await installation()).toEqual(first);
    expect(await db.select().from(shopifyWebhookEvents)).toEqual([
      expect.objectContaining({ id: d.id, topic: "app/uninstalled", shopDomain: SHOP }),
    ]);
  });

  it("a delivery older than the installation is ignored", async () => {
    const before = await installation();
    expect(await handle(delivery({ triggeredAt: new Date(INSTALLED.getTime() - HOUR) }))).toBe("ignored");
    expect(await installation()).toEqual(before);
    expect(await accessToken()).toBe(shop.store.accessToken);
    expect(await connectionOf(siteId)).toMatchObject({ status: "active", lastError: null });
  });

  it("an uninstall triggered before a reinstall leaves the reinstalled store alone", async () => {
    const t0 = new Date(INSTALLED.getTime() + HOUR);
    const t1 = new Date(t0.getTime() + 10 * MINUTE);
    const t2 = new Date(t0.getTime() + 20 * MINUTE);
    expect(await handle(delivery({ triggeredAt: t0 }), t0)).toBe("handled");
    // Reinstalled at T2; a late uninstall delivery (triggered at T1, before the reinstall) arrives after it.
    await install(t2);
    expect(await handle(delivery({ triggeredAt: t1 }), new Date(t2.getTime() + MINUTE))).toBe("ignored");
    expect(await installation()).toMatchObject({ status: "active", installedAt: t2, uninstalledAt: null });
    expect(await accessToken()).toBe(shop.store.accessToken);
  });

  it("the wipe and the unlink commit together: a failing unlink leaves the store as it was", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const d = delivery();
    // The site's unlink (inside the uninstall's transaction) fails.
    await db.execute(`create or replace function fail_unlink() returns trigger as $$ begin raise exception 'boom'; end $$ language plpgsql`);
    await db.execute(`create trigger fail_unlink before update on connections for each row execute function fail_unlink()`);
    await expect(handle(d)).rejects.toThrow();
    expect(await installation()).toMatchObject({ status: "active" });
    expect(await accessToken()).toBe(shop.store.accessToken);
    expect(await connectionOf(siteId)).toMatchObject({ status: "active" });
    expect(await db.select().from(shopifyWebhookEvents)).toEqual([]);

    await db.execute(`drop trigger fail_unlink on connections`);
    expect(await handle(d)).toBe("handled");
    expect(await installation()).toMatchObject({ status: "uninstalled", accessEnc: "" });
    expect(await connectionOf(siteId)).toMatchObject({ status: "disconnected", capabilities: [], lastError: UNINSTALLED_MESSAGE });
    expect(await pausedIds()).toEqual([otherSiteId]);
  });

  it("a retry finishes an uninstall an earlier version left half done (installation wiped, site still linked)", async () => {
    await db
      .update(shopifyInstallations)
      .set({ status: "uninstalled", accessEnc: "", refreshEnc: null, billingStatus: "none", billingPlan: null, uninstalledAt: NOW })
      .where(eq(shopifyInstallations.shopDomain, SHOP));
    expect(await connectionOf(siteId)).toMatchObject({ status: "active" });

    expect(await handle(delivery())).toBe("handled");
    expect(await connectionOf(siteId)).toMatchObject({ status: "disconnected", capabilities: [], lastError: UNINSTALLED_MESSAGE });
    expect((await db.select().from(siteSettings).where(eq(siteSettings.siteId, siteId)))[0].autoTypes).toEqual([]);
    expect(await pausedIds()).toEqual([otherSiteId]);
  });

  it("a second uninstall delivery for a fully uninstalled store changes nothing", async () => {
    expect(await handle(delivery({ triggeredAt: new Date(NOW.getTime() - MINUTE) }))).toBe("handled");
    const before = {
      installation: await installation(),
      connections: await db.select().from(connections),
      settings: await db.select().from(siteSettings),
      sites: await db.select().from(sites),
    };
    expect(await handle(delivery({ triggeredAt: NOW }), new Date(NOW.getTime() + HOUR))).toBe("ignored");
    expect({
      installation: await installation(),
      connections: await db.select().from(connections),
      settings: await db.select().from(siteSettings),
      sites: await db.select().from(sites),
    }).toEqual(before);
    expect(shop.calls).toEqual([]);
  });

  it("uninstall for an unknown shop is ignored", async () => {
    const before = await installation();
    expect(await handle(delivery({ shop: "nobody-here.myshopify.com" }))).toBe("ignored");
    expect(await installation()).toEqual(before);
    expect(await installation("nobody-here.myshopify.com")).toBeUndefined();
  });

  it("after an uninstall, applyItem fails the approved item with the not-connected copy and Shopify is never called", async () => {
    shop.addObject({ type: "product", id: 5, handle: "mug", metafields: { "global.title_tag": "Old title" } });
    const id = await addItem("shopify", "approved");
    expect(await handle(delivery())).toBe("handled");
    const connector = await connectorForSite(db, siteId, shop.fetch);
    expect(await applyItem(db, id, connector, () => NOW)).toBe("failed");
    expect((await db.select().from(changeItems).where(eq(changeItems.id, id)))[0]).toMatchObject({
      status: "failed",
      error: notConnectedItemMessage("shopify"),
      appliedAt: null,
    });
    expect(shop.calls).toEqual([]);
    expect(shop.store.objects.get("gid://shopify/Product/5")!.metafields["global.title_tag"]).toBe("Old title");
  });

  it("a delivery whose handler failed is processed on retry", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const d = delivery();
    const down = Object.assign(new Error("connection reset"), { name: "DbDownError" });
    // The uninstall's transaction fails.
    vi.spyOn(db, "transaction").mockImplementationOnce((() => {
      throw down;
    }) as unknown as typeof db.transaction);
    await expect(handle(d)).rejects.toBe(down);
    expect(await installation()).toMatchObject({ status: "active" });
    // The failed delivery's id was released, so Shopify's retry is handled, not acknowledged as a duplicate.
    expect(await db.select().from(shopifyWebhookEvents)).toEqual([]);
    expect(await handle(d)).toBe("handled");
    expect(await installation()).toMatchObject({ status: "uninstalled", accessEnc: "" });
    expect(await handle(d)).toBe("duplicate");
    expect(error).not.toHaveBeenCalled();
  });
});

describe("app/uninstalled and the paid remainder", () => {
  const DAY = 24 * HOUR;
  const END = new Date(NOW.getTime() + 20 * DAY);
  const remainders = () => db.select().from(shopifyPlanRemainders);

  beforeEach(async () => {
    // The store pays Pro monthly, cycle ending in 20 days (HUI's last Admin API read).
    await db
      .update(shopifyInstallations)
      .set({ billingPlan: "pro", billingInterval: "month", billingPeriodEnd: END, billingSubscriptionId: "gid://shopify/AppSubscription/1" });
  });

  it("app/uninstalled for the billing store keeps the account's plan until the stored cycle end", async () => {
    expect(await handle(delivery({ triggeredAt: new Date(NOW.getTime() - MINUTE) }))).toBe("handled");
    expect(await remainders()).toMatchObject([{ accountId: "acc1", shopDomain: SHOP, shopName: "HUI Dev Test", plan: "pro", interval: "month", endsAt: END }]);
    expect(await installation()).toMatchObject({ status: "uninstalled", accessEnc: "", refreshEnc: null, billingStatus: "none" });
    expect(await connectionOf(siteId)).toMatchObject({ status: "disconnected", lastError: UNINSTALLED_MESSAGE });
    // Pro covers both sites: nothing is paused, nothing deleted.
    expect(await pausedIds()).toEqual([]);
    expect(await db.select().from(sites)).toHaveLength(2);
    expect(shop.calls).toEqual([]);
  });

  it("a duplicate delivery grants one remainder", async () => {
    const d = delivery({ triggeredAt: new Date(NOW.getTime() - MINUTE) });
    expect(await handle(d)).toBe("handled");
    expect(await handle(d, new Date(NOW.getTime() + HOUR))).toBe("duplicate");
    expect(await handle(delivery({ triggeredAt: NOW }), new Date(NOW.getTime() + HOUR))).toBe("ignored");
    expect(await remainders()).toHaveLength(1);
  });

  it("a delivery older than the installation grants nothing", async () => {
    expect(await handle(delivery({ triggeredAt: new Date(INSTALLED.getTime() - HOUR) }))).toBe("ignored");
    expect(await remainders()).toEqual([]);
  });

  it("shop/redact keeps the remainder but blanks its store", async () => {
    expect(await handle(delivery())).toBe("handled");
    expect(await handle(delivery({ topic: "shop/redact" }), new Date(NOW.getTime() + 48 * HOUR))).toBe("handled");
    expect(await installation()).toBeUndefined();
    expect(await remainders()).toMatchObject([{ accountId: "acc1", shopDomain: null, shopName: null, plan: "pro", endsAt: END }]);
  });

  it("removed after a renewal HUI hadn't read: the renewed cycle is kept, for a store whose token broke too", async () => {
    const ended = new Date(NOW.getTime() - 2 * DAY);
    await db.update(shopifyInstallations).set({ billingInterval: "year", billingPeriodEnd: ended, status: "error" });
    expect(await handle(delivery())).toBe("handled");
    const renewed = new Date(ended);
    renewed.setUTCFullYear(ended.getUTCFullYear() + 1);
    expect(await remainders()).toMatchObject([{ plan: "pro", interval: "year", endsAt: renewed }]);
  });

  it.each([
    ["a cancel was asked for", { billingCancelRequestedId: "gid://shopify/AppSubscription/1" }],
    ["a test charge", { billingTest: true }],
  ])("%s: a cycle end that has passed is not rolled forward", async (_what, over) => {
    await db.update(shopifyInstallations).set({ billingPeriodEnd: new Date(NOW.getTime() - 2 * DAY), ...over });
    expect(await handle(delivery())).toBe("handled");
    expect(await remainders()).toEqual([]);
  });

  it("removed while a plan waits for its first bill: only the paid plan is kept, and the unapproved page is forgotten", async () => {
    await db.insert(shopifyPlanRemainders).values({ accountId: "acc1", shopDomain: SHOP, shopName: "HUI Dev Test", plan: "starter", interval: "year", endsAt: END });
    await db.update(shopifyInstallations).set({ billingPlan: "agency", billingPeriodEnd: new Date(NOW.getTime() + 5 * DAY), billingBillsFrom: END, billingPendingSubscriptionId: "gid://shopify/AppSubscription/2", billingPendingCreatedAt: NOW });
    await db.insert(shopifyCreatedCharges).values({ id: "gid://shopify/AppSubscription/2", shopDomain: SHOP, plan: "pro", interval: "month", replacementBehavior: "STANDARD", replacesId: "gid://shopify/AppSubscription/1" });
    expect(await handle(delivery())).toBe("handled");
    expect(await remainders()).toMatchObject([{ plan: "starter", endsAt: END }]);
    expect(await installation()).toMatchObject({ billingPendingSubscriptionId: null, billingPendingCreatedAt: null, billingBillsFrom: null });
    expect(await db.select().from(shopifyCreatedCharges)).toEqual([]);
  });

  it("uninstalling a store that never paid leaves no remainder", async () => {
    await db.update(shopifyInstallations).set({ billingStatus: "none", billingPlan: null });
    expect(await handle(delivery())).toBe("handled");
    expect(await remainders()).toEqual([]);
  });

  it("a reinstalled store grants nothing until it is relinked", async () => {
    // A first uninstall with no stored cycle end: no remainder.
    await db.update(shopifyInstallations).set({ billingPeriodEnd: null });
    const t0 = new Date(INSTALLED.getTime() + HOUR);
    expect(await handle(delivery({ triggeredAt: t0 }), t0)).toBe("handled");
    // Reinstalled (the link stays cut) and a charge stored for it; then removed again.
    const t1 = new Date(t0.getTime() + HOUR);
    await install(t1);
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "pro", billingInterval: "month", billingPeriodEnd: END });
    expect(await handle(delivery({ triggeredAt: new Date(t1.getTime() + MINUTE) }))).toBe("handled");
    expect(await remainders()).toEqual([]);
  });
});

describe("app_subscriptions/update", () => {
  const reads = () => shop.graphqlCalls().filter((c) => c.operation?.startsWith("HuiAppSubscriptions"));

  it("a plan-update delivery re-reads the Admin API and trusts nothing in the payload", async () => {
    // Stored as active; the Admin API says the store has no charge now.
    expect(await handle(delivery({ topic: "app_subscriptions/update" }))).toBe("handled");
    expect(reads()).toHaveLength(1);
    expect(await installation()).toMatchObject({ billingStatus: "none", billingPlan: null, billingCheckedAt: NOW });

    // The Admin API is down: the delivery is still handled and the stored answer stays.
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    shop.addAppSubscription({ name: "HUI Pro", amount: "129.0" });
    shop.store.graphqlStatuses = [503];
    expect(await handle(delivery({ topic: "app_subscriptions/update" }), new Date(NOW.getTime() + HOUR))).toBe("handled");
    expect(await installation()).toMatchObject({ billingStatus: "none", billingPlan: null, billingCheckedAt: NOW });
    for (const args of error.mock.calls) expect(args.map(String).join(" ")).not.toContain("shpat_");

    // A plan update for an uninstalled store asks nobody.
    await handle(delivery({ triggeredAt: new Date(NOW.getTime() + HOUR) }), new Date(NOW.getTime() + 2 * HOUR));
    const before = shop.graphqlCalls().length;
    expect(await handle(delivery({ topic: "app_subscriptions/update" }), new Date(NOW.getTime() + 3 * HOUR))).toBe("handled");
    expect(shop.graphqlCalls()).toHaveLength(before);
    expect(await installation()).toMatchObject({ status: "uninstalled", billingStatus: "none" });
  });

  it("a body that says ACTIVE grants nothing when the Admin API says none", async () => {
    // The handler is given headers only: whatever the body said, the Admin API's answer is stored.
    await db.update(shopifyInstallations).set({ billingStatus: "none", billingPlan: null });
    shop.addAppSubscription({ name: "HUI Agency", amount: "279.0", status: "DECLINED" });
    expect(await handle(delivery({ topic: "app_subscriptions/update" }))).toBe("handled");
    expect(await installation()).toMatchObject({ billingStatus: "none", billingPlan: null, billingSubscriptionId: null });
    expect(await db.select().from(shopifyPlanRemainders)).toEqual([]);
  });

  it("a body naming a higher tier or a later end date changes neither the tier nor a remainder", async () => {
    const end = new Date(NOW.getTime() + 20 * 24 * HOUR);
    const sub = shop.addAppSubscription({ name: "HUI Starter", amount: "49.0", currentPeriodEnd: end.toISOString() });
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "starter", billingInterval: "month", billingPeriodEnd: end, billingSubscriptionId: sub.id });
    await db.insert(shopifyPlanRemainders).values({ accountId: "acc1", shopDomain: SHOP, plan: "pro", interval: "month", endsAt: end });
    expect(await handle(delivery({ topic: "app_subscriptions/update" }))).toBe("handled");
    expect(reads()).toHaveLength(1);
    expect(await installation()).toMatchObject({ billingPlan: "starter", billingPeriodEnd: end, billingSubscriptionId: sub.id });
    expect(await db.select().from(shopifyPlanRemainders)).toMatchObject([{ plan: "pro", endsAt: end }]);
  });

  it("reads the Admin API even within 30 s of the last check: the plan just changed", async () => {
    // The return link checked a moment ago, before Shopify had the new plan in place.
    await db.update(shopifyInstallations).set({ billingStatus: "none", billingCheckedAt: new Date(NOW.getTime() - 5_000), billingAttemptedAt: new Date(NOW.getTime() - 5_000) });
    shop.addAppSubscription({ name: "HUI Pro", amount: "129.0" });
    expect(await handle(delivery({ topic: "app_subscriptions/update" }))).toBe("handled");
    expect(reads()).toHaveLength(1);
    expect(await installation()).toMatchObject({ billingStatus: "active", billingPlan: "pro", billingCheckedAt: NOW });
  });
});

describe("privacy topics", () => {
  /** Every row a privacy topic could touch; webhook ids except the deliveries handled since (`handled`). */
  const snapshot = async (handled: string[] = []) => ({
    installations: await db.select().from(shopifyInstallations),
    connections: await db.select().from(connections),
    items: await db.select().from(changeItems),
    sites: await db.select().from(sites),
    settings: await db.select().from(siteSettings),
    webhookEvents: (await db.select().from(shopifyWebhookEvents)).filter((e) => !handled.includes(e.id)),
  });

  it("customer topics change nothing", async () => {
    await addItem("shopify");
    await handle(delivery());
    const before = await snapshot();
    expect(before.webhookEvents).toHaveLength(1);
    const dataRequest = delivery({ topic: "customers/data_request" });
    const redact = delivery({ topic: "customers/redact" });
    expect(await handle(dataRequest)).toBe("handled");
    expect(await handle(redact)).toBe("handled");
    expect(await snapshot([dataRequest.id, redact.id])).toEqual(before);
    expect(shop.calls).toEqual([]);
  });

  it("shop/redact deletes the uninstalled installation, its connection and shopify items, keeps the site, its manual items and its articles", async () => {
    const shopifyItem = await addItem("shopify");
    const manualItem = await addItem("manual", "pending", "page:/about");
    const [topic] = await db
      .insert(articleTopics)
      .values({ siteId, title: "How to pick a mug", targetQuery: "how to pick a mug", queryKey: "how to pick a mug", intent: "informational", source: "ai" })
      .returning({ id: articleTopics.id });
    const [article] = await db.insert(articles).values({ siteId, topicId: topic.id, status: "ready", title: "How to pick a mug" }).returning({ id: articles.id });
    await db.update(siteSettings).set({ storefrontPasswordEnc: "sealed-storefront-password" }).where(eq(siteSettings.siteId, siteId));
    const uninstall = delivery();
    expect(await handle(uninstall)).toBe("handled");
    // Another store's delivery ids stay.
    await db.insert(shopifyWebhookEvents).values({ id: "other-store-delivery", topic: "app/uninstalled", shopDomain: "hui-other-test.myshopify.com" });

    const redact = delivery({ topic: "shop/redact" });
    expect(await handle(redact, new Date(NOW.getTime() + 48 * HOUR))).toBe("handled");

    expect(await installation()).toBeUndefined();
    expect(await db.select().from(connections)).toEqual([]);
    expect((await db.select({ id: changeItems.id }).from(changeItems)).map((i) => i.id)).toEqual([manualItem]);
    expect(shopifyItem).not.toBe(manualItem);
    expect((await db.select({ id: sites.id }).from(sites)).map((s) => s.id).sort()).toEqual([siteId, otherSiteId].sort());
    expect((await db.select({ id: articles.id }).from(articles)).map((a) => a.id)).toEqual([article.id]);
    expect((await db.select().from(siteSettings).where(eq(siteSettings.siteId, siteId)))[0].storefrontPasswordEnc).toBeNull();
    // The store's earlier delivery ids are gone; this delivery's own stays, so a retry of it is a duplicate.
    expect((await db.select({ id: shopifyWebhookEvents.id }).from(shopifyWebhookEvents)).map((e) => e.id).sort()).toEqual(["other-store-delivery", redact.id].sort());
    expect(await handle(redact)).toBe("duplicate");
    // HUI never touches the store itself.
    expect(shop.calls).toEqual([]);
  });

  it("shop/redact leaves a reinstalled store alone", async () => {
    await addItem("shopify");
    expect(await handle(delivery({ triggeredAt: new Date(INSTALLED.getTime() + HOUR) }))).toBe("handled");
    await install(new Date(INSTALLED.getTime() + 2 * HOUR));
    const before = await snapshot();
    expect(before.webhookEvents).toHaveLength(1);
    const redact = delivery({ topic: "shop/redact" });
    expect(await handle(redact)).toBe("ignored");
    expect(await snapshot([redact.id])).toEqual(before);
    expect(await accessToken()).toBe(shop.store.accessToken);
  });

  describe("shop/redact for a store in error (its uninstall webhook may have been lost)", () => {
    /** The token was rejected once (installation and link in `error`); the access token is still in date. */
    const breakStore = () =>
      db.update(shopifyInstallations).set({ status: "error", lastError: "Shopify didn't accept HUI's request." }).where(eq(shopifyInstallations.shopDomain, SHOP));

    it("Shopify rejecting the stored token means the app is gone: one shop { id } call, then the store is redacted", async () => {
      await addItem("shopify");
      await breakStore();
      // Uninstalling revokes the token.
      shop.store.accessToken = "shpat_fake_issued_after_uninstall";
      const at = new Date(INSTALLED.getTime() + 30 * MINUTE);
      expect(await handle(delivery({ topic: "shop/redact" }), at)).toBe("handled");
      expect(shop.graphqlCalls()).toHaveLength(1);
      expect(shop.graphqlCalls()[0].operation).toBe("HuiShopCheck");
      expect(await installation()).toBeUndefined();
      expect(await db.select().from(connections)).toEqual([]);
      expect(await db.select().from(changeItems)).toEqual([]);
      // Only the probe: no mutation, nothing deleted in the store.
      expect(shop.calls.filter((c) => /mutation/.test(c.document ?? ""))).toEqual([]);
    });

    it("a store that still answers keeps everything", async () => {
      await addItem("shopify");
      await breakStore();
      const before = await snapshot();
      const redact = delivery({ topic: "shop/redact" });
      expect(await handle(redact, new Date(INSTALLED.getTime() + 30 * MINUTE))).toBe("ignored");
      expect(shop.graphqlCalls()).toHaveLength(1);
      expect(await snapshot([redact.id])).toEqual(before);
    });

    // Shopify sends shop/redact 48 hours after the uninstall: by then the access token (1 hour)
    // has long expired, and an `error` row is never refreshed by the keepalive. The probe asks
    // with the refresh token instead (90 days), under the installation row's lock.
    const REDACT_AT = new Date(INSTALLED.getTime() + 48 * HOUR + 5 * MINUTE);

    it("48 h after a lost uninstall: Shopify rejecting the refresh token means the app is gone, so the store is redacted", async () => {
      await addItem("shopify");
      await breakStore();
      // Uninstalling revoked both tokens.
      shop.store.refreshToken = "shprt_fake_issued_after_uninstall";
      shop.store.accessToken = "shpat_fake_issued_after_uninstall";
      expect(await handle(delivery({ topic: "shop/redact" }), REDACT_AT)).toBe("handled");
      expect(shop.tokenCalls()).toHaveLength(1);
      expect(shop.tokenCalls()[0].form).toMatchObject({ grant_type: "refresh_token" });
      expect(shop.graphqlCalls()).toEqual([]);
      expect(await installation()).toBeUndefined();
      expect(await db.select().from(connections)).toEqual([]);
      expect(await db.select().from(changeItems)).toEqual([]);
      expect(shop.calls.filter((c) => /mutation/.test(c.document ?? ""))).toEqual([]);
    });

    it("48 h later on a store that still has HUI: the refresh works, the rotated pair is stored, one shop { id } call, everything kept", async () => {
      await addItem("shopify");
      await breakStore();
      const redact = delivery({ topic: "shop/redact" });
      expect(await handle(redact, REDACT_AT)).toBe("ignored");
      expect(shop.tokenCalls()).toHaveLength(1);
      expect(shop.graphqlCalls().map((c) => c.operation)).toEqual(["HuiShopCheck"]);
      // Shopify retired the old refresh token when it answered: the new pair must be kept.
      const row = await installation();
      expect(row).toMatchObject({ status: "error" });
      expect(await accessToken()).toBe(shop.store.accessToken);
      expect(decryptSecret(row.refreshEnc!, SECRET_CONTEXT.shopifyRefreshToken(SHOP))).toBe(shop.store.refreshToken);
      expect(row.tokenExpiresAt!.getTime()).toBeGreaterThan(REDACT_AT.getTime());
      expect(await connectionOf(siteId)).toMatchObject({ platform: "shopify" });
      expect(await db.select().from(changeItems)).toHaveLength(1);
    });

    it("a refresh token whose own time is up proves nothing: no call, nothing deleted", async () => {
      await breakStore();
      await db.update(shopifyInstallations).set({ refreshExpiresAt: new Date(REDACT_AT.getTime() - HOUR) });
      const before = await snapshot();
      const redact = delivery({ topic: "shop/redact" });
      expect(await handle(redact, REDACT_AT)).toBe("ignored");
      expect(shop.calls).toEqual([]);
      expect(await snapshot([redact.id])).toEqual(before);
    });

    it("48 h later with Shopify's token endpoint unreachable: the delivery fails so Shopify retries it, nothing changed", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      await breakStore();
      const before = await snapshot();
      const down: FetchLike = async (url, init) =>
        String(url).includes("/admin/oauth/access_token") ? new Response("unavailable", { status: 503 }) : shop.fetch(url, init);
      const redact = delivery({ topic: "shop/redact" });
      await expect(handleShopifyWebhook(db, redact, { fetch: down, now: REDACT_AT })).rejects.toThrow();
      expect(await snapshot()).toEqual(before);
    });

    it("a reinstall landing between the probe and the wipe is kept (the wipe re-checks the row it probed)", async () => {
      await addItem("shopify");
      await breakStore();
      shop.store.accessToken = "shpat_fake_issued_after_uninstall";
      const at = new Date(INSTALLED.getTime() + 30 * MINUTE);
      const reinstallAt = new Date(INSTALLED.getTime() + 20 * MINUTE);
      // The probe's shop { id } is rejected; before its answer arrives, the merchant installs again.
      const racing: FetchLike = async (url, init) => {
        const res = await shop.fetch(url, init);
        if (String(url).includes("/graphql.json") && res.status === 401) {
          shop.store.accessToken = "shpat_fake_reinstalled";
          await install(reinstallAt);
        }
        return res;
      };
      const redact = delivery({ topic: "shop/redact" });
      expect(await handleShopifyWebhook(db, redact, { fetch: racing, now: at })).toBe("ignored");
      expect(await installation()).toMatchObject({ status: "active" });
      expect((await installation()).installedAt.getTime()).toBe(reinstallAt.getTime());
      expect(await accessToken()).toBe("shpat_fake_reinstalled");
      expect(await connectionOf(siteId)).toMatchObject({ platform: "shopify" });
      expect((await connectionOf(siteId)).status).not.toBe("disconnected");
      expect(await db.select().from(changeItems)).toHaveLength(1);
    });

    it("Shopify unreachable: the delivery fails so Shopify retries it, nothing deleted", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      await breakStore();
      shop.store.graphqlStatuses.push(503, 503, 503, 503, 503, 503);
      const redact = delivery({ topic: "shop/redact" });
      await expect(handle(redact, new Date(INSTALLED.getTime() + 30 * MINUTE))).rejects.toThrow();
      expect(await installation()).toMatchObject({ status: "error" });
      expect((await db.select().from(shopifyWebhookEvents)).map((e) => e.id)).not.toContain(redact.id);
    });
  });
});

describe("topics HUI does not handle", () => {
  it("an unknown topic is ignored and changes nothing", async () => {
    const before = await installation();
    expect(await handle(delivery({ topic: "products/update" }))).toBe("ignored");
    expect(await installation()).toEqual(before);
  });
});
