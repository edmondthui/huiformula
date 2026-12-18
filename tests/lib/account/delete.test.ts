import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteAccount, deleteSite, type StripeSubscriptionsApi } from "@/lib/account/delete";
import { encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { refreshShopifyBilling } from "@/lib/billing/shopify-billing";
import { createTestDb } from "../../helpers/db";
import { fakeShopify, type FakeShopify } from "../../helpers/fake-shopify";

const {
  account, aiCredentials, articleCapUses, articleTopics, articles, interviewMessages, siteWritingProfiles, auditReports, billingCustomers, changeItems, connections, dailyReadouts, findings,
  freeAuditClaims, shopifyInstallations, shopifyPlanRemainders, shopifyWebhookEvents, gscConnections, gscDailyTotals, gscWindows, pageChanges, pageSnapshots, pageState, runSteps, runs, session,
  siteSettings, sites, subscriptions, user, verification, waitlist,
} = schema;

let db: Db;
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  db = await createTestDb();
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

/** Seeds a user with a site and a row in every table that hangs off it. */
async function seedUser(id: string, opts: { googleEmail?: string } = {}) {
  const email = `${id}@example.com`;
  await db.insert(user).values({ id, name: id, email });
  await db.insert(session).values({ id: `${id}-s`, token: `${id}-t`, userId: id, expiresAt: new Date(Date.now() + 3_600_000), updatedAt: new Date() });
  await db.insert(account).values({ id: `${id}-a`, accountId: id, providerId: "credential", userId: id, updatedAt: new Date() });
  await db.insert(verification).values({ id: `${id}-v`, identifier: email, value: "tok", expiresAt: new Date(Date.now() + 3_600_000) });
  await db.insert(waitlist).values({ email: email.toUpperCase() });
  const [site] = await db.insert(sites).values({ accountId: id, url: `https://${id}.example/`, domain: `${id}.example` }).returning();
  const [run] = await db.insert(runs).values({ siteId: site.id, type: "audit", mode: "free", tokenBudget: 1 }).returning();
  const [daily] = await db.insert(runs).values({ siteId: site.id, type: "daily", mode: "paid", tokenBudget: 1, localDate: "2026-12-01" }).returning();
  await db.insert(runSteps).values({ runId: run.id, name: "crawl", status: "ok" });
  await db.insert(pageSnapshots).values({ runId: run.id, url: "https://x/", data: {} });
  await db.insert(findings).values({ runId: run.id, code: "c", category: "c", severity: "low", message: "m", evidence: {} });
  await db.insert(auditReports).values({ runId: run.id, partial: false, categoryScores: {}, actionPlan: {}, notMeasured: {} });
  await db.insert(freeAuditClaims).values({ userId: id, domain: `${id}.example`, ip: "1.2.3.4", runId: run.id });
  await db.insert(pageState).values({ siteId: site.id, url: "https://x/", snapshot: {} as never });
  await db.insert(pageChanges).values({ runId: daily.id, siteId: site.id, url: "https://x/", kind: "new_page" });
  await db.insert(dailyReadouts).values({ runId: daily.id, siteId: site.id, data: {} });
  await db.insert(gscConnections).values({
    siteId: site.id, accountId: id, googleEmail: opts.googleEmail ?? `${id}@gmail.com`, refreshTokenEnc: encryptSecret(`refresh-${id}`),
  });
  await db.insert(gscDailyTotals).values({ siteId: site.id, date: "2026-12-01", clicks: 1, impressions: 1, ctr: 1, position: 1 });
  await db.insert(gscWindows).values({ siteId: site.id, window: "current", startDate: "2026-11-01", endDate: "2026-11-28", rows: [] });
  await db.insert(aiCredentials).values({
    accountId: id, provider: "anthropic", model: "m", keyEnc: encryptSecret("sk-key", SECRET_CONTEXT.aiKey(id)), keyLast4: "-key", validatedAt: new Date(),
  });
  await db.insert(connections).values({
    siteId: site.id, platform: "wordpress", status: "active", wpUrl: `https://${id}.example`, wpUser: "u",
    secretEnc: encryptSecret("pw", SECRET_CONTEXT.wpPassword(site.id)), capabilities: [],
  });
  await db.insert(changeItems).values({
    siteId: site.id, type: "meta_description", target: { kind: "site" } as never, targetKey: "k", proposedValue: "v", reason: "r", sourceRunId: daily.id, mode: "manual",
  });
  await db.insert(siteSettings).values({ siteId: site.id });
  await db.insert(articleTopics).values({ siteId: site.id, title: "t", targetQuery: "q", queryKey: "q", intent: "informational" as never, source: "ai", sourceRunId: run.id });
  const [topic] = await db.select().from(articleTopics).where(eq(articleTopics.siteId, site.id));
  const [article] = await db.insert(articles).values({ siteId: site.id, topicId: topic.id, status: "writing", runId: daily.id }).returning();
  await db.insert(interviewMessages).values({ articleId: article.id, role: "owner", content: "hello" });
  await db.insert(siteWritingProfiles).values({ siteId: site.id });
  // A cap use that outlived its article (rejected): no article_id link to follow.
  await db.insert(articleCapUses).values({ siteId: site.id, articleId: null, countedAt: new Date() });
  await db.update(runs).set({ articleId: article.id }).where(eq(runs.id, run.id));
  return { site, email };
}

const OWNED_TABLES = [
  sites, runs, runSteps, pageSnapshots, findings, auditReports, freeAuditClaims, pageState, pageChanges, dailyReadouts, gscConnections,
  gscDailyTotals, gscWindows, aiCredentials, connections, changeItems, siteSettings, articleTopics, articles, articleCapUses, interviewMessages, siteWritingProfiles, waitlist, verification, session, account, user,
];

const google = () =>
  vi.fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>(async () => new Response("", { status: 200 })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;

function fakeStripe(subs: { id: string; status: string }[]) {
  const cancel = vi.fn(async (id: string) => ({ id, status: "canceled" }));
  const list = vi.fn<(p: { customer: string; status: string }) => AsyncIterable<{ id: string; status: string }>>(() => ({
    async *[Symbol.asyncIterator]() {
      for (const s of subs) yield s;
    },
  }));
  return { api: { subscriptions: { list, cancel } } as unknown as StripeSubscriptionsApi, cancel, list };
}

describe("deleteAccount", () => {
  it("deletes every row the user owns and leaves other users' rows alone", async () => {
    await seedUser("alice");
    await seedUser("bob");
    const before = Object.fromEntries(await Promise.all(OWNED_TABLES.map(async (t, i) => [i, (await db.select().from(t)).length])));

    const fetchImpl = google();
    const res = await deleteAccount(db, "alice", { fetch: fetchImpl, stripe: null });
    expect(res).toEqual({ deleted: true, gscTokensRevoked: 1, subscriptionsCanceled: 0 });

    for (const [i, t] of OWNED_TABLES.entries()) {
      // Every table had exactly one row per user (two in runs): exactly half is left.
      expect((await db.select().from(t)).length, `table #${i}`).toBe(before[i] / 2);
    }
    const [bob] = await db.select().from(user);
    expect(bob.id).toBe("bob");
    expect((await db.select().from(sites)).every((s) => s.accountId === "bob")).toBe(true);
    expect((await db.select().from(waitlist)).map((w) => w.email)).toEqual(["BOB@EXAMPLE.COM"]);
    expect((await db.select().from(freeAuditClaims)).map((c) => c.userId)).toEqual(["bob"]);
  });

  it("deletes the installation and webhook events for the account's shop", async () => {
    const { site: a } = await seedUser("alice");
    const { site: b } = await seedUser("bob");
    const mk = (shop: string) => ({ shopDomain: shop, appId: "app", status: "active" as const, installedAt: new Date(), accessEnc: "x" });
    await db.insert(shopifyInstallations).values([mk("alice-shop.myshopify.com"), mk("bob-shop.myshopify.com")]);
    await db.insert(shopifyWebhookEvents).values([
      { id: "w1", topic: "app/uninstalled", shopDomain: "alice-shop.myshopify.com" },
      { id: "w2", topic: "app/uninstalled", shopDomain: "bob-shop.myshopify.com" },
    ]);
    await db.update(connections).set({ platform: "shopify", shopDomain: "alice-shop.myshopify.com", secretEnc: "" }).where(eq(connections.siteId, a.id));
    await db.update(connections).set({ platform: "shopify", shopDomain: "bob-shop.myshopify.com", secretEnc: "" }).where(eq(connections.siteId, b.id));

    await deleteAccount(db, "alice", { fetch: google(), stripe: null });

    expect((await db.select().from(shopifyInstallations)).map((r) => r.shopDomain)).toEqual(["bob-shop.myshopify.com"]);
    expect((await db.select().from(shopifyWebhookEvents)).map((r) => r.id)).toEqual(["w2"]);
  });

  it("deleting the account deletes its remainders", async () => {
    await seedUser("alice");
    await seedUser("bob");
    const row = (accountId: string) => ({ accountId, shopDomain: `${accountId}-shop.myshopify.com`, plan: "pro" as const, interval: "month" as const, endsAt: new Date("2027-01-01T00:00:00Z") });
    await db.insert(shopifyPlanRemainders).values([row("alice"), row("bob")]);
    await deleteAccount(db, "alice", { fetch: google(), stripe: null });
    expect((await db.select().from(shopifyPlanRemainders)).map((r) => r.accountId)).toEqual(["bob"]);
  });

  it("keeps the installation of a shop another account's live connection holds", async () => {
    const { site: a } = await seedUser("alice");
    const { site: b } = await seedUser("bob");
    const shop = "shared-shop.myshopify.com";
    await db.insert(shopifyInstallations).values({ shopDomain: shop, appId: "app", status: "active", installedAt: new Date(), accessEnc: "x" });
    await db.insert(shopifyWebhookEvents).values({ id: "w1", topic: "app/uninstalled", shopDomain: shop });
    await db.update(connections).set({ platform: "shopify", status: "disconnected", shopDomain: shop, secretEnc: "" }).where(eq(connections.siteId, a.id));
    await db.update(connections).set({ platform: "shopify", shopDomain: shop, secretEnc: "" }).where(eq(connections.siteId, b.id));

    await deleteAccount(db, "alice", { fetch: google(), stripe: null });

    expect((await db.select().from(shopifyInstallations)).map((r) => r.shopDomain)).toEqual([shop]);
    expect((await db.select().from(shopifyWebhookEvents)).map((r) => r.id)).toEqual(["w1"]);
  });

  it("revokes the user's Search Console token at Google, but not one another user's site shares", async () => {
    await seedUser("alice");
    const fetchImpl = google();
    await deleteAccount(db, "alice", { fetch: fetchImpl, stripe: null });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe("https://oauth2.googleapis.com/revoke");
    expect(String(init?.body)).toBe("token=refresh-alice");

    await seedUser("carol", { googleEmail: "shared@gmail.com" });
    await seedUser("dave", { googleEmail: "Shared@gmail.com" });
    const second = google();
    expect((await deleteAccount(db, "carol", { fetch: second, stripe: null })).gscTokensRevoked).toBe(0);
    expect(second).not.toHaveBeenCalled();
  });

  it("a Google revoke failure is logged and doesn't block deletion", async () => {
    await seedUser("alice");
    const failing = vi.fn(async () => {
      throw new TypeError("network down");
    }) as unknown as typeof fetch;
    const res = await deleteAccount(db, "alice", { fetch: failing, stripe: null });
    expect(res.deleted).toBe(true);
    expect(await db.select().from(user)).toHaveLength(0);
    expect(warn).toHaveBeenCalled();
    for (const args of warn.mock.calls) expect(args.join(" ")).not.toContain("refresh-alice");
  });

  it("cancels live Stripe subscriptions immediately and keeps the billing records", async () => {
    await seedUser("alice");
    await db.insert(billingCustomers).values({ accountId: "alice", stripeCustomerId: "cus_alice" });
    await db.insert(subscriptions).values({ id: "sub_mirror", accountId: "alice", status: "active", plan: "starter", interval: "month" });
    const stripe = fakeStripe([
      { id: "sub_mirror", status: "active" },
      { id: "sub_old", status: "canceled" },
      { id: "sub_trial", status: "trialing" },
    ]);
    const res = await deleteAccount(db, "alice", { fetch: google(), stripe: stripe.api });
    expect(res.subscriptionsCanceled).toBe(2);
    expect(stripe.list).toHaveBeenCalledWith(expect.objectContaining({ customer: "cus_alice", status: "all" }));
    expect(stripe.cancel.mock.calls.map((c) => c[0]).sort()).toEqual(["sub_mirror", "sub_trial"]);
    expect(await db.select().from(billingCustomers)).toHaveLength(1);
    expect(await db.select().from(user)).toHaveLength(0);
  });

  it("does not delete anything when the Stripe cancellation fails", async () => {
    await seedUser("alice");
    await db.insert(billingCustomers).values({ accountId: "alice", stripeCustomerId: "cus_alice" });
    const stripe = fakeStripe([{ id: "sub_1", status: "active" }]);
    stripe.cancel.mockRejectedValueOnce(new Error("stripe down"));
    await expect(deleteAccount(db, "alice", { fetch: google(), stripe: stripe.api })).rejects.toThrow("stripe down");
    expect(await db.select().from(user).where(eq(user.id, "alice"))).toHaveLength(1);
    expect(await db.select().from(sites)).toHaveLength(1);
  });

  it("refuses to drop a paying account when billing isn't configured", async () => {
    await seedUser("alice");
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "alice", status: "active", plan: "starter", interval: "month" });
    await expect(deleteAccount(db, "alice", { fetch: google(), stripe: null })).rejects.toThrow(/Billing is not configured/);
    expect(await db.select().from(user)).toHaveLength(1);
  });

  it("an unknown user is a no-op", async () => {
    await seedUser("bob");
    expect(await deleteAccount(db, "nobody", { fetch: google(), stripe: null })).toEqual({ deleted: false, gscTokensRevoked: 0, subscriptionsCanceled: 0 });
    expect(await db.select().from(user)).toHaveLength(1);
  });
});

describe("deleteAccount cancels the HUI charges of the account's Shopify stores", () => {
  const SHOP = "hui-dev-test.myshopify.com";
  const SHOP_B = "hui-dev-test-b.myshopify.com";
  const END = new Date(Math.floor(Date.now() / 1000) * 1000 + 20 * 86_400_000);
  let shop: FakeShopify;
  let shopB: FakeShopify;
  const net = ((url: string, init: never) => (new URL(url).host === SHOP_B ? shopB : shop).fetch(url, init)) as FakeShopify["fetch"];
  const remove = (id = "alice") => deleteAccount(db, id, { fetch: google(), stripe: null, shopifyFetch: net });
  const cancels = (f: FakeShopify) => f.billingCalls("HuiAppSubscriptionCancel").map((c) => c.variables);

  beforeEach(() => {
    shop = fakeShopify();
    shopB = fakeShopify({ shop: SHOP_B });
    vi.stubEnv("SHOPIFY_CLIENT_ID", shop.store.clientId);
    vi.stubEnv("SHOPIFY_CLIENT_SECRET", shop.store.clientSecret);
  });

  /** A store linked to a new site of the account, with a live Pro charge unless `over` says otherwise. */
  async function store(f: FakeShopify, accountId = "alice", over: Partial<typeof shopifyInstallations.$inferInsert> = {}, link: "active" | "disconnected" = "active") {
    const s = f.store.shop;
    const sub = f.addAppSubscription({ name: "HUI Pro", amount: "129.0", currentPeriodEnd: END.toISOString() });
    await db.insert(shopifyInstallations).values({
      shopDomain: s, shopName: f === shop ? "Store A" : "Store B", appId: f.store.clientId, scopes: f.store.scope, status: "active", installedAt: new Date("2026-12-01T00:00:00Z"),
      accessEnc: encryptSecret(f.store.accessToken, SECRET_CONTEXT.shopifyAccessToken(s)), refreshEnc: encryptSecret(f.store.refreshToken, SECRET_CONTEXT.shopifyRefreshToken(s)),
      tokenExpiresAt: new Date(Date.now() + 30 * 86_400_000), refreshExpiresAt: new Date(Date.now() + 80 * 86_400_000),
      billingStatus: "active", billingPlan: "pro", billingInterval: "month", billingPeriodEnd: END, billingSubscriptionId: sub.id, ...over,
    });
    const [site] = await db.insert(sites).values({ accountId, url: `https://${s}/`, domain: s }).returning();
    await db.insert(connections).values({ siteId: site.id, platform: "shopify", status: link, shopDomain: s, secretEnc: "", capabilities: [] });
    return sub;
  }

  it("cancels each store's active charge by id, without proration, before the tokens go; an unapproved change is left to expire", async () => {
    await seedUser("alice");
    const a = await store(shop);
    const pending = shop.addAppSubscription({ name: "HUI Agency", amount: "279.0", status: "PENDING", currentPeriodEnd: null });
    await db.update(shopifyInstallations).set({ billingPendingSubscriptionId: pending.id, billingPendingCreatedAt: new Date() });
    const b = await store(shopB);
    expect((await remove()).deleted).toBe(true);
    expect(cancels(shop)).toEqual([{ id: a.id, prorate: false }]);
    expect(cancels(shopB)).toEqual([{ id: b.id, prorate: false }]);
    expect(await db.select().from(shopifyInstallations)).toHaveLength(0);
    expect(await db.select().from(user)).toHaveLength(0);
  });

  it("a change approved since HUI last read the store is the one that bills: it is cancelled too", async () => {
    await seedUser("alice");
    await store(shop);
    const pending = shop.addAppSubscription({ name: "HUI Agency", amount: "279.0", status: "PENDING", currentPeriodEnd: null, replacementBehavior: "STANDARD" });
    await db.update(shopifyInstallations).set({ billingPendingSubscriptionId: pending.id, billingPendingCreatedAt: new Date() });
    shop.approveAppSubscription(pending.id);
    expect((await remove()).deleted).toBe(true);
    expect(shop.store.billing.subscriptions.map((s) => s.status)).toEqual(["CANCELLED", "CANCELLED"]);
  });

  describe("an unapproved charge on record", () => {
    const pending = (createdAt: Date) =>
      store(shop, "alice", { billingStatus: "none", billingPlan: null, billingInterval: null, billingPeriodEnd: null, billingSubscriptionId: null, billingPendingSubscriptionId: "gid://shopify/AppSubscription/9", billingPendingCreatedAt: createdAt });
    beforeEach(async () => {
      await seedUser("alice");
      vi.spyOn(console, "error").mockImplementation(() => undefined);
    });

    it("may have been approved: while Shopify can't say, nothing is deleted, and trying again finishes it", async () => {
      const a = await pending(new Date());
      a.status = "PENDING";
      shop.store.graphqlStatuses = [503, 503, 503];
      await expect(remove()).rejects.toMatchObject({ name: "ShopifyCancelNotConfirmed", store: "Store A" });
      expect(await db.select().from(user)).toHaveLength(1);
      expect(await db.select().from(shopifyInstallations)).toHaveLength(1);
      shop.store.graphqlStatuses = [];
      // Shopify answers and nothing is active: it is left to expire.
      expect((await remove()).deleted).toBe(true);
      expect(cancels(shop)).toEqual([]);
    });

    it("past the two days it can be approved in, it blocks nothing", async () => {
      const a = await pending(new Date(Date.now() - 49 * 3_600_000));
      a.status = "EXPIRED";
      shop.store.graphqlStatuses = [503, 503, 503];
      expect((await remove()).deleted).toBe(true);
      expect(shop.graphqlCalls().length).toBeGreaterThan(0);
      expect(cancels(shop)).toEqual([]);
    });
  });

  it("a cancel Shopify doesn't confirm stops the deletion and names the store; trying again finishes it", async () => {
    await seedUser("alice");
    const a = await store(shop);
    const fetchImpl = google();
    shop.store.userErrors.HuiAppSubscriptionCancel = [{ field: ["id"], message: "no" }];
    const err = await deleteAccount(db, "alice", { fetch: fetchImpl, stripe: null, shopifyFetch: net }).then(() => null, (e: Error) => e);
    expect(err).toMatchObject({ name: "ShopifyCancelNotConfirmed", store: "Store A" });
    expect(await db.select().from(user)).toHaveLength(1);
    expect(await db.select().from(shopifyInstallations)).toHaveLength(1);
    expect(shop.appSubscription(a.id)!.status).toBe("ACTIVE");
    expect(fetchImpl).not.toHaveBeenCalled();
    shop.store.userErrors = {};
    expect((await remove()).deleted).toBe(true);
    expect(shop.appSubscription(a.id)!.status).toBe("CANCELLED");
  });

  it("a charge cancelled before the deletion stopped still leaves the paid time", async () => {
    await seedUser("alice");
    await store(shop);
    await store(shopB, "alice", { installedAt: new Date("2026-12-02T00:00:00Z") });
    shopB.store.graphqlStatuses = [503, 503];
    await expect(remove()).rejects.toMatchObject({ store: "Store B" });
    await refreshShopifyBilling(db, SHOP, { fetch: net, maxAgeMs: 0, planChanged: true });
    expect(await db.select().from(shopifyPlanRemainders)).toMatchObject([{ accountId: "alice", shopDomain: SHOP, plan: "pro", endsAt: END }]);
  });

  it("a store HUI was uninstalled from is not asked and blocks nothing", async () => {
    await seedUser("alice");
    await store(shop, "alice", { status: "uninstalled", accessEnc: "", refreshEnc: "" });
    expect((await remove()).deleted).toBe(true);
    expect(shop.calls).toHaveLength(0);
  });

  it("a disconnected store's charge is cancelled too: its tokens go with the account", async () => {
    await seedUser("alice");
    const a = await store(shop, "alice", {}, "disconnected");
    expect((await remove()).deleted).toBe(true);
    expect(shop.appSubscription(a.id)!.status).toBe("CANCELLED");
  });

  it("a store another account has linked since is left alone", async () => {
    await seedUser("alice");
    const { site } = await seedUser("bob");
    const a = await store(shop, "alice", {}, "disconnected");
    await db.update(connections).set({ platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "" }).where(eq(connections.siteId, site.id));
    expect((await remove()).deleted).toBe(true);
    expect(shop.calls).toHaveLength(0);
    expect(shop.appSubscription(a.id)!.status).toBe("ACTIVE");
  });

  describe("a store HUI has stored as having no charge", () => {
    const NONE = { billingStatus: "none", billingPlan: null, billingInterval: null, billingPeriodEnd: null, billingSubscriptionId: null } as const;
    beforeEach(async () => {
      await seedUser("alice");
      vi.spyOn(console, "error").mockImplementation(() => undefined);
    });

    it("is asked, and with nothing active nothing is cancelled", async () => {
      (await store(shop, "alice", NONE)).status = "CANCELLED";
      expect((await remove()).deleted).toBe(true);
      expect(shop.graphqlCalls()).toHaveLength(1);
      expect(cancels(shop)).toEqual([]);
    });

    it("a charge Shopify says is active is cancelled, whatever HUI stored", async () => {
      const a = await store(shop, "alice", NONE);
      expect((await remove()).deleted).toBe(true);
      expect(cancels(shop)).toEqual([{ id: a.id, prorate: false }]);
      expect(a.status).toBe("CANCELLED");
    });

    it("that cancel not confirmed stops the deletion", async () => {
      const a = await store(shop, "alice", NONE);
      shop.store.userErrors.HuiAppSubscriptionCancel = [{ field: ["id"], message: "no" }];
      await expect(remove()).rejects.toMatchObject({ name: "ShopifyCancelNotConfirmed", store: "Store A" });
      expect(a.status).toBe("ACTIVE");
      expect(await db.select().from(shopifyInstallations)).toHaveLength(1);
    });

    it("can't be read and nothing says a charge may exist: it never blocks", async () => {
      (await store(shop, "alice", { ...NONE, status: "error" })).status = "CANCELLED";
      expect((await remove()).deleted).toBe(true);
    });

    it.each([
      ["a cancel that was never confirmed", { billingCancelRequestedId: "gid://shopify/AppSubscription/8" }],
      ["a duplicate charge HUI has not seen end", { billingDuplicateId: "gid://shopify/AppSubscription/8" }],
    ])("can't be read and %s is on record: nothing is deleted", async (_what, over) => {
      await store(shop, "alice", { ...NONE, ...over });
      shop.store.graphqlStatuses = [503, 503, 503];
      await expect(remove()).rejects.toMatchObject({ name: "ShopifyCancelNotConfirmed" });
      expect(await db.select().from(user)).toHaveLength(1);
      shop.store.graphqlStatuses = [];
      expect((await remove()).deleted).toBe(true);
    });

    it("a duplicate HUI could not cancel is cancelled before the tokens go", async () => {
      await store(shopB);
      const a = await store(shop, "alice", NONE);
      shop.store.userErrors.HuiAppSubscriptionCancel = [{ field: ["id"], message: "no" }];
      await refreshShopifyBilling(db, SHOP, { fetch: net, maxAgeMs: 0, planChanged: true, sendEmail: async () => undefined });
      expect((await db.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, SHOP)))[0]).toMatchObject({ billingStatus: "none", billingDuplicateId: a.id });
      shop.store.userErrors = {};
      expect((await remove()).deleted).toBe(true);
      expect(a.status).toBe("CANCELLED");
    });
  });

  describe("deleteSite", () => {
    const NONE = { billingStatus: "none", billingPlan: null, billingInterval: null, billingPeriodEnd: null, billingSubscriptionId: null } as const;
    const removeSite = async () => {
      await db.update(runs).set({ status: "succeeded" });
      const [site] = await db.select().from(sites).where(eq(sites.domain, SHOP));
      return deleteSite(db, "alice", site.id, { fetch: google(), shopifyFetch: net });
    };
    beforeEach(async () => {
      await seedUser("alice");
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });

    it("a charge HUI hasn't read is stored, and the site is refused until the plan is cancelled", async () => {
      const a = await store(shop, "alice", NONE);
      expect(await removeSite()).toEqual({ deleted: false, reason: "store_billed" });
      // Stored now, so the Billing page shows it and can cancel it.
      expect((await db.select().from(shopifyInstallations))[0]).toMatchObject({ billingStatus: "active", billingPlan: "pro", billingSubscriptionId: a.id });
      expect(cancels(shop)).toEqual([]);
    });

    it("no charge in Shopify: the site goes", async () => {
      (await store(shop, "alice", NONE)).status = "CANCELLED";
      expect((await removeSite()).deleted).toBe(true);
    });

    it("a duplicate is cancelled first; while Shopify refuses, the site stays", async () => {
      await store(shopB);
      const a = await store(shop, "alice", NONE);
      shop.store.userErrors.HuiAppSubscriptionCancel = [{ field: ["id"], message: "no" }];
      expect(await removeSite()).toEqual({ deleted: false, reason: "store_unchecked" });
      shop.store.userErrors = {};
      expect((await removeSite()).deleted).toBe(true);
      expect(a.status).toBe("CANCELLED");
    });

    it("can't be read: refused only when a charge may exist", async () => {
      await store(shop, "alice", { ...NONE, billingPendingSubscriptionId: "gid://shopify/AppSubscription/9", billingPendingCreatedAt: new Date() });
      shop.store.graphqlStatuses = [503, 503, 503];
      expect(await removeSite()).toEqual({ deleted: false, reason: "store_unchecked" });
      await db.update(shopifyInstallations).set({ billingPendingCreatedAt: new Date(Date.now() - 49 * 3_600_000), billingAttemptedAt: null });
      shop.store.graphqlStatuses = [503, 503, 503];
      expect((await removeSite()).deleted).toBe(true);
    });
  });

  it("a stopped charge that could resume (frozen) is cancelled when Shopify allows it, and never blocks", async () => {
    await seedUser("alice");
    const a = await store(shop, "alice", { billingStatus: "none", billingPlan: null, billingInterval: null, billingPeriodEnd: null });
    a.status = "FROZEN";
    shop.store.userErrors.HuiAppSubscriptionCancel = [{ field: ["id"], message: "no" }];
    expect((await remove()).deleted).toBe(true);
    expect(cancels(shop)).toEqual([{ id: a.id, prorate: false }]);
  });
});

describe("deleteSite", () => {
  const SITE_TABLES = [
    runs, runSteps, pageSnapshots, findings, auditReports, freeAuditClaims, pageState, pageChanges, dailyReadouts, gscConnections,
    gscDailyTotals, gscWindows, connections, changeItems, siteSettings, articleTopics, articles, articleCapUses, interviewMessages, siteWritingProfiles,
  ];
  const count = async (t: (typeof SITE_TABLES)[number]) => (await db.select().from(t)).length;
  /** seedUser's runs start queued: finish them so the site isn't busy. */
  const finishRuns = () => db.update(runs).set({ status: "succeeded" });

  it("deletes the site and everything hanging off it; the account, its key and its other sites stay", async () => {
    const { site } = await seedUser("u1");
    const [other] = await db.insert(sites).values({ accountId: "u1", url: "https://second.example/", domain: "second.example" }).returning();
    await db.insert(runs).values({ siteId: other.id, type: "audit", mode: "paid", status: "succeeded", tokenBudget: 1 });
    await finishRuns();
    const fetchImpl = google();

    expect(await deleteSite(db, "u1", site.id, { fetch: fetchImpl })).toEqual({ deleted: true, gscTokensRevoked: 1 });

    expect((await db.select().from(sites)).map((s) => s.id)).toEqual([other.id]);
    for (const t of SITE_TABLES.filter((t) => t !== runs)) expect(await count(t)).toBe(0);
    expect(await db.select().from(runs)).toHaveLength(1);
    expect(await db.select().from(user)).toHaveLength(1);
    expect(await db.select().from(aiCredentials)).toHaveLength(1);
    expect(await db.select().from(session)).toHaveLength(1);
  });

  it("never removes another account's site", async () => {
    const { site } = await seedUser("owner");
    await seedUser("intruder");
    expect(await deleteSite(db, "intruder", site.id, { fetch: google() })).toEqual({ deleted: false, reason: "not_found" });
    expect(await db.select().from(sites)).toHaveLength(2);
  });

  it("refuses while one of its runs is queued or running, and changes nothing", async () => {
    const { site } = await seedUser("u1");
    await db.insert(runs).values({ siteId: site.id, type: "topics", mode: "paid", status: "running", tokenBudget: 1 });
    const fetchImpl = google();
    expect(await deleteSite(db, "u1", site.id, { fetch: fetchImpl })).toEqual({ deleted: false, reason: "busy" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await db.select().from(sites)).toHaveLength(1);
    expect(await db.select().from(gscConnections)).toHaveLength(1);
  });

  it("keeps the Search Console grant when another site of the same account uses that Google account", async () => {
    const { site } = await seedUser("u1", { googleEmail: "shared@gmail.com" });
    const [other] = await db.insert(sites).values({ accountId: "u1", url: "https://second.example/", domain: "second.example" }).returning();
    await db.insert(gscConnections).values({ siteId: other.id, accountId: "u1", googleEmail: "Shared@gmail.com", refreshTokenEnc: encryptSecret("refresh-2") });
    await finishRuns();
    const fetchImpl = google();
    expect(await deleteSite(db, "u1", site.id, { fetch: fetchImpl })).toEqual({ deleted: true, gscTokensRevoked: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await db.select().from(gscConnections)).toHaveLength(1);
  });

  describe("a Shopify store's installation", () => {
    const SHOP = "hui-dev-test.myshopify.com";
    const install = (shop = SHOP) =>
      db.insert(shopifyInstallations).values({ shopDomain: shop, appId: "app", status: "active", installedAt: new Date(), accessEnc: "x", refreshEnc: "y" });
    const linkShop = (siteId: string, status: "active" | "error" | "disconnected" = "active", shop = SHOP) =>
      db.update(connections).set({ platform: "shopify", status, shopDomain: shop, secretEnc: "" }).where(eq(connections.siteId, siteId));

    it("removing the site that held the store's only connection drops the installation and its webhook ids, and calls only Google", async () => {
      const { site } = await seedUser("u1");
      await finishRuns();
      await install();
      await install("other-store.myshopify.com");
      await db.insert(shopifyWebhookEvents).values([
        { id: "w1", topic: "app/uninstalled", shopDomain: SHOP },
        { id: "w2", topic: "app/uninstalled", shopDomain: "other-store.myshopify.com" },
      ]);
      await linkShop(site.id);
      const fetchImpl = google();

      expect(await deleteSite(db, "u1", site.id, { fetch: fetchImpl })).toEqual({ deleted: true, gscTokensRevoked: 1 });

      expect((await db.select().from(shopifyInstallations)).map((r) => r.shopDomain)).toEqual(["other-store.myshopify.com"]);
      expect((await db.select().from(shopifyWebhookEvents)).map((r) => r.id)).toEqual(["w2"]);
      // The one request is Search Console's revoke: nothing goes to Shopify.
      expect(fetchImpl.mock.calls.map((c) => String(c[0]))).toEqual(["https://oauth2.googleapis.com/revoke"]);
    });

    it("a site whose store holds a live charge is not removed; once the charge is gone it is", async () => {
      const { site } = await seedUser("u1");
      await finishRuns();
      await install();
      await linkShop(site.id);
      await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "pro", billingInterval: "month" });
      const fetchImpl = google();
      expect(await deleteSite(db, "u1", site.id, { fetch: fetchImpl })).toEqual({ deleted: false, reason: "store_billed" });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(await db.select().from(sites)).toHaveLength(1);
      expect(await db.select().from(shopifyInstallations)).toHaveLength(1);
      await db.update(shopifyInstallations).set({ billingStatus: "none" });
      expect((await deleteSite(db, "u1", site.id, { fetch: fetchImpl })).deleted).toBe(true);
    });

    it("a disconnected link on the removed site still counts: no connection left means no installation", async () => {
      const { site } = await seedUser("u1");
      await finishRuns();
      await install();
      await linkShop(site.id, "disconnected");
      await deleteSite(db, "u1", site.id, { fetch: google() });
      expect(await db.select().from(shopifyInstallations)).toHaveLength(0);
    });

    it.each([
      ["active", "disconnected"],
      ["disconnected", "active"],
      ["disconnected", "error"],
      ["disconnected", "disconnected"],
    ] as const)("keeps the installation while another account's connection row names the shop (removed %s, other %s)", async (mine, status) => {
      const { site } = await seedUser("u1");
      const { site: other } = await seedUser("u2");
      await finishRuns();
      await install();
      await db.insert(shopifyWebhookEvents).values({ id: "w1", topic: "app/uninstalled", shopDomain: SHOP });
      await linkShop(site.id, mine);
      await linkShop(other.id, status);

      await deleteSite(db, "u1", site.id, { fetch: google() });

      expect(await db.select().from(shopifyInstallations)).toHaveLength(1);
      expect(await db.select().from(shopifyWebhookEvents)).toHaveLength(1);
    });

    it("leaves the installation alone when the removed site isn't linked to the store", async () => {
      const { site } = await seedUser("u1");
      await finishRuns();
      await install();
      await deleteSite(db, "u1", site.id, { fetch: google() });
      expect(await db.select().from(shopifyInstallations)).toHaveLength(1);
    });

    it("Remove site then Delete account leaves no installation row", async () => {
      const { site } = await seedUser("u1");
      await db.insert(sites).values({ accountId: "u1", url: "https://second.example/", domain: "second.example" });
      await finishRuns();
      await install();
      await linkShop(site.id);

      await deleteSite(db, "u1", site.id, { fetch: google() });
      await deleteAccount(db, "u1", { fetch: google(), stripe: null });

      expect(await db.select().from(shopifyInstallations)).toHaveLength(0);
      expect(await db.select().from(user)).toHaveLength(0);
    });

    it("Remove site then Delete account, when another site of the account names the store too", async () => {
      const { site } = await seedUser("u1");
      const [second] = await db.insert(sites).values({ accountId: "u1", url: "https://second.example/", domain: "second.example" }).returning();
      await db.insert(connections).values({ siteId: second.id, platform: "shopify", status: "disconnected", shopDomain: SHOP, secretEnc: "", capabilities: [] });
      await finishRuns();
      await install();
      await linkShop(site.id);

      await deleteSite(db, "u1", site.id, { fetch: google() });
      // The account's other site still names the store, so the installation stays for now...
      expect(await db.select().from(shopifyInstallations)).toHaveLength(1);
      await deleteAccount(db, "u1", { fetch: google(), stripe: null });
      // ...and goes with the account.
      expect(await db.select().from(shopifyInstallations)).toHaveLength(0);
      expect(await db.select().from(connections)).toHaveLength(0);
    });
  });
});
