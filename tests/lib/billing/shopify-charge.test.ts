import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import { encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, shopifyPlanRemainders, sites, user } from "@/lib/db/schema";
import type { Interval, PlanId } from "@/lib/billing/plans";
import {
  cancelAndConfirm,
  cancelShopifyChargeById,
  shopifyChargeState,
  createShopifyCharge,
  readShopifyCharge,
  ShopifyChargeError,
  shopifyPendingElsewhereMessage,
  type ShopifyChargeResult,
} from "@/lib/billing/shopify-charge";
import { createTestDb } from "../../helpers/db";
import { fakeShopify, type FakeShopify } from "../../helpers/fake-shopify";

const SHOP = "hui-dev-test.myshopify.com";
const SHOP_B = "hui-dev-test-b.myshopify.com";
const ORIGIN = "https://huiformula.com";
const NOW = new Date("2026-12-16T12:00:00Z");
const DAY = 24 * 60 * 60_000;
const SUB_ID = "gid://shopify/AppSubscription/28000000001";

let db: Db;
let shop: FakeShopify;
let shopB: FakeShopify;
let fetch: FetchLike;

/** Both fake stores behind one fetch, by host. */
const both = (): FetchLike => (url, init) => (new URL(url).host === SHOP_B ? shopB.fetch(url, init) : shop.fetch(url, init));

async function site(accountId: string, domain: string, pausedAt: Date | null = null): Promise<string> {
  const [row] = await db.insert(sites).values({ accountId, url: `https://${domain}/`, domain, pausedAt }).returning();
  return row.id;
}

async function install(
  fake: FakeShopify,
  over: Partial<typeof shopifyInstallations.$inferInsert> = {},
): Promise<void> {
  const s = fake.store.shop;
  await db.insert(shopifyInstallations).values({
    shopDomain: s,
    appId: fake.store.clientId,
    scopes: fake.store.scope,
    status: "active",
    installedAt: new Date("2026-12-01T00:00:00Z"),
    accessEnc: encryptSecret(fake.store.accessToken, SECRET_CONTEXT.shopifyAccessToken(s)),
    refreshEnc: encryptSecret(fake.store.refreshToken, SECRET_CONTEXT.shopifyRefreshToken(s)),
    tokenExpiresAt: new Date(NOW.getTime() + 30 * 60_000),
    refreshExpiresAt: new Date(NOW.getTime() + 80 * DAY),
    ...over,
  });
}

/** The store's stored active charge, as Task 7 will store it. */
const paying = (plan: PlanId, interval: Interval, subscriptionId = SUB_ID): Partial<typeof shopifyInstallations.$inferInsert> => ({
  billingStatus: "active",
  billingPlan: plan,
  billingInterval: interval,
  billingPeriodEnd: new Date(NOW.getTime() + 20 * DAY),
  billingSubscriptionId: subscriptionId,
});

async function link(siteId: string, shopDomain: string, status: "active" | "error" | "disconnected" = "active") {
  await db.insert(connections).values({ siteId, platform: "shopify", status, shopDomain, secretEnc: "", capabilities: [] });
}

const installation = async (s = SHOP) => (await db.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, s)))[0];

const create = (over: Partial<Parameters<typeof createShopifyCharge>[1]> = {}) =>
  createShopifyCharge(db, { accountId: "acct", shopDomain: SHOP, plan: "pro", interval: "month", origin: ORIGIN, ...over }, { fetch, now: NOW });

async function refusal(p: Promise<unknown>): Promise<ShopifyChargeError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ShopifyChargeError);
  return err as ShopifyChargeError;
}

/** The approval page of a created charge (fails the test on a `kept` result). */
function urlOf(r: ShopifyChargeResult): string {
  if (!("confirmationUrl" in r)) throw new Error(`expected a confirmation URL, got ${JSON.stringify(r)}`);
  return r.confirmationUrl;
}

const createVars = (fake = shop) => fake.billingCalls("HuiAppSubscriptionCreate").map((c) => c.variables);

beforeEach(async () => {
  vi.unstubAllEnvs();
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  db = await createTestDb();
  shop = fakeShopify();
  shopB = fakeShopify({ shop: SHOP_B });
  vi.stubEnv("SHOPIFY_CLIENT_ID", shop.store.clientId);
  vi.stubEnv("SHOPIFY_CLIENT_SECRET", shop.store.clientSecret);
  fetch = both();
  await db.insert(user).values([
    { id: "acct", name: "Acct", email: "acct@x.com", emailVerified: true },
    { id: "other", name: "Other", email: "other@x.com", emailVerified: true },
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("createShopifyCharge", () => {
  it("creates the charge with the PLANS price and returns Shopify's confirmation URL", async () => {
    await install(shop);
    await link(await site("acct", "a.example"), SHOP);
    const confirmationUrl = urlOf(await create({ plan: "pro", interval: "year" }));
    const [vars] = createVars();
    expect(vars).toEqual({
      name: "HUI Pro (annual)",
      returnUrl: `${ORIGIN}/api/shopify/billing/return?shop=${SHOP}`,
      test: true,
      replacementBehavior: "STANDARD",
      lineItems: [{ plan: { appRecurringPricingDetails: { price: { amount: "1290.00", currencyCode: "USD" }, interval: "ANNUAL" } } }],
    });
    expect(vars).not.toHaveProperty("trialDays");
    expect(String(vars?.returnUrl).endsWith("/api/shopify/billing/return?shop=hui-dev-test.myshopify.com")).toBe(true);
    const created = shop.store.billing.subscriptions.at(-1)!;
    expect(created).toMatchObject({ name: "HUI Pro (annual)", status: "PENDING", amount: "1290.0", interval: "ANNUAL" });
    expect(confirmationUrl).toMatch(/^https:\/\/admin\.shopify\.com\/store\/hui-dev-test\/charges\//);
  });

  it.each([
    ["pro", "month", "starter", "month"],
    ["pro", "year", "starter", "year"],
    ["pro", "year", "pro", "month"],
  ] as const)("a downgrade is created to start at the next billing cycle (%s %s → %s %s)", async (fromPlan, fromInterval, plan, interval) => {
    await install(shop, paying(fromPlan, fromInterval));
    await link(await site("acct", "a.example"), SHOP);
    await create({ plan, interval });
    expect(createVars()[0]?.replacementBehavior).toBe("APPLY_ON_NEXT_BILLING_CYCLE");
  });

  it.each([
    ["starter", "month", "pro", "month"],
    ["pro", "month", "pro", "year"],
    [null, null, "starter", "month"],
  ] as const)("an upgrade and a first charge use STANDARD (%s %s → %s %s)", async (fromPlan, fromInterval, plan, interval) => {
    await install(shop, fromPlan ? paying(fromPlan, fromInterval!) : {});
    await link(await site("acct", "a.example"), SHOP);
    await create({ plan, interval });
    expect(createVars()[0]?.replacementBehavior).toBe("STANDARD");
  });

  it("a change of plan records the pending subscription id only and grants nothing", async () => {
    const s = await site("acct", "a.example");
    await install(shop, paying("pro", "month"));
    await link(s, SHOP);
    const before = await installation();
    await create({ plan: "starter", interval: "month" });
    const created = shop.store.billing.subscriptions.at(-1)!;
    const after = await installation();
    expect(after.billingPendingSubscriptionId).toBe(created.id);
    const unchanged = (r: typeof after) => ({ ...r, billingPendingSubscriptionId: null, billingPendingCreatedAt: null, updatedAt: null });
    expect(unchanged(after)).toEqual(unchanged(before));
    expect(after).toMatchObject({ billingStatus: "active", billingPlan: "pro", billingInterval: "month", billingSubscriptionId: SUB_ID });
    expect((await db.select({ pausedAt: sites.pausedAt }).from(sites).where(eq(sites.id, s)))[0].pausedAt).toBeNull();
    expect(await db.select().from(shopifyPlanRemainders)).toEqual([]);
  });

  it("a first charge records its id and creation time as pending and grants nothing", async () => {
    await install(shop);
    await link(await site("acct", "a.example"), SHOP);
    await create();
    expect(await installation()).toMatchObject({
      billingPendingSubscriptionId: shop.store.billing.subscriptions.at(-1)!.id,
      billingPendingCreatedAt: NOW,
      billingStatus: "none",
      billingPlan: null,
      billingSubscriptionId: null,
    });
    expect(await db.select().from(shopifyPlanRemainders)).toEqual([]);
  });

  it("a second first charge in the same store takes over as the pending one; the first is left to expire", async () => {
    await install(shop);
    await link(await site("acct", "a.example"), SHOP);
    await create({ plan: "pro" });
    const first = shop.store.billing.subscriptions.at(-1)!;
    await create({ plan: "agency" });
    expect(shop.billingCalls("HuiAppSubscriptionCancel")).toEqual([]);
    expect(shop.appSubscription(first.id)?.status).toBe("PENDING");
    expect((await installation()).billingPendingSubscriptionId).toBe(shop.store.billing.subscriptions.at(-1)!.id);
  });

  it("a second change takes over as the pending one, and Shopify is never asked to cancel the first", async () => {
    await install(shop, paying("agency", "month"));
    await link(await site("acct", "a.example"), SHOP);
    await create({ plan: "pro", interval: "month" });
    const first = shop.store.billing.subscriptions.at(-1)!;
    await create({ plan: "starter", interval: "month" });
    const second = shop.store.billing.subscriptions.at(-1)!;
    expect(second.id).not.toBe(first.id);
    expect(shop.billingCalls("HuiAppSubscriptionCancel")).toEqual([]);
    expect((await installation()).billingPendingSubscriptionId).toBe(second.id);
  });

  it("a pending id that is the active charge is never cancelled", async () => {
    await install(shop, { ...paying("pro", "month"), billingPendingSubscriptionId: SUB_ID });
    await link(await site("acct", "a.example"), SHOP);
    await create({ plan: "starter", interval: "month" });
    expect(shop.billingCalls("HuiAppSubscriptionCancel")).toEqual([]);
    expect((await installation()).billingPendingSubscriptionId).toBe(shop.store.billing.subscriptions.at(-1)!.id);
  });


  it("choosing the current plan while a change is unapproved asks Shopify nothing and says the change expires", async () => {
    await install(shop, paying("pro", "month"));
    await link(await site("acct", "a.example"), SHOP);
    await create({ plan: "starter", interval: "month" });
    const pending = shop.store.billing.subscriptions.at(-1)!;
    const before = shop.calls.length;
    const kept = { kept: "pro", message: "Your plan stays Pro. The change you didn't approve expires on its own." };
    expect(await create({ plan: "pro", interval: "month" })).toEqual(kept);
    // Said again if asked again; nothing is sent, and the plan is as it was.
    expect(await create({ plan: "pro", interval: "month" })).toEqual(kept);
    expect(shop.calls).toHaveLength(before);
    expect(shop.appSubscription(pending.id)?.status).toBe("PENDING");
    expect(await installation()).toMatchObject({ billingStatus: "active", billingPlan: "pro", billingSubscriptionId: SUB_ID });
  });

  it("choosing the current plan makes no request", async () => {
    await install(shop, paying("pro", "year"));
    await link(await site("acct", "a.example"), SHOP);
    expect((await refusal(create({ plan: "pro", interval: "year" }))).code).toBe("refused");
    expect(shop.calls).toEqual([]);
  });

  it("a development store gets a test charge and a live store does not", async () => {
    await install(shop);
    await link(await site("acct", "a.example"), SHOP);
    await create();
    shop.store.billing.partnerDevelopment = false;
    await create({ plan: "starter" });
    expect(createVars().map((v) => v?.test)).toEqual([true, false]);
  });

  it("refuses a store linked to another account", async () => {
    await install(shop);
    await link(await site("other", "o.example"), SHOP);
    expect((await refusal(create())).code).toBe("not_linked");
    expect(shop.calls).toEqual([]);
  });

  it("refuses an uninstalled store", async () => {
    await install(shop, { status: "uninstalled", accessEnc: "", refreshEnc: null });
    await link(await site("acct", "a.example"), SHOP);
    expect((await refusal(create())).code).toBe("not_installed");
    expect(shop.calls).toEqual([]);
  });

  it("refuses a store with a disconnected link", async () => {
    await install(shop);
    await link(await site("acct", "a.example"), SHOP, "disconnected");
    expect((await refusal(create())).code).toBe("not_linked");
    expect(shop.calls).toEqual([]);
  });

  it("refuses a second store while another store of the account has an active charge", async () => {
    shopB.store.billing.partnerDevelopment = false;
    await install(shop, paying("pro", "month"));
    await install(shopB);
    await link(await site("acct", "a.example"), SHOP);
    await link(await site("acct", "b.example"), SHOP_B);
    expect((await refusal(create({ shopDomain: SHOP_B, plan: "agency" }))).code).toBe("other_store_billed");
    expect(createVars(shopB)).toEqual([]);
  });

  it("allows a new charge in the billing store itself (a change of plan)", async () => {
    await install(shop, paying("pro", "month"));
    await install(shopB);
    await link(await site("acct", "a.example"), SHOP);
    await link(await site("acct", "b.example"), SHOP_B);
    await create({ plan: "agency", interval: "month" });
    expect(createVars()).toHaveLength(1);
  });

  it("two concurrent posts for two stores create one charge", async () => {
    await install(shop);
    await install(shopB);
    await link(await site("acct", "a.example"), SHOP);
    await link(await site("acct", "b.example"), SHOP_B);
    const results = await Promise.allSettled([
      create({ plan: "agency", interval: "month" }),
      create({ shopDomain: SHOP_B, plan: "agency", interval: "month" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const rejected = results.find((r) => r.status === "rejected");
    expect((rejected as PromiseRejectedResult).reason).toBeInstanceOf(ShopifyChargeError);
    expect(((rejected as PromiseRejectedResult).reason as ShopifyChargeError).code).toBe("other_store_billed");
    expect(createVars(shop).length + createVars(shopB).length).toBe(1);
  });

  it("a pending first charge in another store blocks a charge here, naming that store", async () => {
    shop.store.billing.partnerDevelopment = false;
    shopB.store.billing.partnerDevelopment = false;
    await install(shop, { shopName: "Dev Test A" });
    await install(shopB);
    await link(await site("acct", "a.example"), SHOP);
    await link(await site("acct", "b.example"), SHOP_B);
    await create();
    const err = await refusal(create({ shopDomain: SHOP_B }));
    expect(err.code).toBe("other_store_billed");
    expect(err.message).toBe(shopifyPendingElsewhereMessage("Dev Test A"));
    expect(err.message).toBe(
      "A plan was started in Dev Test A and is waiting for approval there. Approve it in that store, or wait up to two days for it to expire.",
    );
    expect(createVars(shopB)).toEqual([]);
  });

  it("a pending first charge older than 48 hours no longer blocks another store", async () => {
    await install(shop, { billingPendingSubscriptionId: "gid://shopify/AppSubscription/27000000001", billingPendingCreatedAt: new Date(NOW.getTime() - 48 * 60 * 60_000 - 1000) });
    await install(shopB);
    await link(await site("acct", "a.example"), SHOP);
    await link(await site("acct", "b.example"), SHOP_B);
    await create({ shopDomain: SHOP_B });
    expect(createVars(shopB)).toHaveLength(1);
  });

  it("a pending charge in an uninstalled store does not block another store", async () => {
    await install(shop, { status: "uninstalled", billingPendingSubscriptionId: "gid://shopify/AppSubscription/27000000001", billingPendingCreatedAt: NOW });
    await install(shopB);
    await link(await site("acct", "a.example"), SHOP);
    await link(await site("acct", "b.example"), SHOP_B);
    await create({ shopDomain: SHOP_B });
    expect(createVars(shopB)).toHaveLength(1);
  });

  it("Agency for an account with 12 active sites needs the confirmation", async () => {
    shop.store.billing.partnerDevelopment = false;
    await install(shop);
    const first = await site("acct", "a.example");
    await link(first, SHOP);
    for (let i = 2; i <= 12; i++) await site("acct", `s${i}.example`);
    await site("acct", "paused.example", NOW);
    expect((await refusal(create({ plan: "agency" }))).code).toBe("confirm_pause_required");
    expect(createVars()).toEqual([]);
    await create({ plan: "agency", confirmPause: true });
    expect(createVars()).toHaveLength(1);
  });

  it("Agency for an account with 10 active sites needs no confirmation", async () => {
    await install(shop);
    await link(await site("acct", "a.example"), SHOP);
    for (let i = 2; i <= 10; i++) await site("acct", `s${i}.example`);
    await create({ plan: "agency" });
    expect(createVars()).toHaveLength(1);
  });

  it("a userErrors reply is refused with fixed copy", async () => {
    await install(shop);
    await link(await site("acct", "a.example"), SHOP);
    shop.store.userErrors.HuiAppSubscriptionCreate = [{ field: ["returnUrl"], message: "Return URL secret-detail-42 is invalid" }];
    const err = await refusal(create());
    expect(err.code).toBe("refused");
    expect(err.message).not.toContain("secret-detail-42");
    expect(await installation()).toMatchObject({ billingPendingSubscriptionId: null });
  });

  it.each([
    ["another host", "https://evil.example/charges/1?signature=x"],
    ["http", "http://admin.shopify.com/store/hui-dev-test/charges/1"],
    ["another store", "https://other-store.myshopify.com/admin/charges/1"],
    ["none", null],
  ])("a confirmation URL on %s is refused", async (_label, url) => {
    await install(shop, paying("agency", "month"));
    await link(await site("acct", "a.example"), SHOP);
    shop.store.billing.confirmationUrl = () => url;
    expect((await refusal(create())).code).toBe("refused");
    expect((await installation()).billingPendingSubscriptionId).toBeNull();
  });

  it("a confirmation URL on the store's own host is accepted", async () => {
    await install(shop);
    await link(await site("acct", "a.example"), SHOP);
    shop.store.billing.confirmationUrl = () => `https://${SHOP}/admin/charges/1/confirm?signature=x`;
    expect(urlOf(await create())).toBe(`https://${SHOP}/admin/charges/1/confirm?signature=x`);
  });

  it("an Admin API failure is unavailable and records nothing", async () => {
    await install(shop, paying("agency", "month"));
    await link(await site("acct", "a.example"), SHOP);
    shop.store.graphqlStatuses = [502];
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await refusal(create())).code).toBe("unavailable");
    expect((await installation()).billingPendingSubscriptionId).toBeNull();
  });
});

describe("readShopifyCharge", () => {
  beforeEach(async () => {
    await install(shop);
  });

  it("maps an active charge to its tier, interval, cycle end and id", async () => {
    const sub = shop.addAppSubscription({ name: "HUI Pro", amount: "129.0", interval: "EVERY_30_DAYS", currentPeriodEnd: "2027-01-15T10:00:00Z", test: true });
    expect(await readShopifyCharge(db, SHOP, { fetch })).toEqual({
      charge: { id: sub.id, plan: "pro", interval: "month", known: true, test: true, periodEnd: new Date("2027-01-15T10:00:00Z") },
      developmentStore: true,
    });
    expect(shop.graphqlCalls()).toHaveLength(1);
  });

  it("maps a charge by its price when the name is not HUI's (amount as Shopify returns it)", async () => {
    shop.addAppSubscription({ name: "Something else", amount: "129.0", interval: "EVERY_30_DAYS" });
    const { charge } = await readShopifyCharge(db, SHOP, { fetch });
    expect(charge).toMatchObject({ plan: "pro", interval: "month", known: true });
  });

  it.each(["PENDING", "DECLINED", "EXPIRED", "CANCELLED", "FROZEN"] as const)("%s is not a charge", async (status) => {
    shop.addAppSubscription({ name: "HUI Agency", amount: "279.0", status, currentPeriodEnd: null });
    expect(await readShopifyCharge(db, SHOP, { fetch })).toEqual({ charge: null, developmentStore: true });
  });

  it("the active one among others is the charge", async () => {
    shop.addAppSubscription({ name: "HUI Pro", status: "CANCELLED" });
    const active = shop.addAppSubscription({ name: "HUI Starter (annual)", amount: "490.0", interval: "ANNUAL" });
    expect((await readShopifyCharge(db, SHOP, { fetch })).charge).toMatchObject({ id: active.id, plan: "starter", interval: "year" });
  });

  it("a test charge on a store that is not a development store is not a charge", async () => {
    shop.store.billing.partnerDevelopment = false;
    shop.addAppSubscription({ name: "HUI Pro", test: true });
    expect(await readShopifyCharge(db, SHOP, { fetch })).toEqual({ charge: null, developmentStore: false });
  });

  it("a live charge on a live store is a charge", async () => {
    shop.store.billing.partnerDevelopment = false;
    shop.addAppSubscription({ name: "HUI Pro", test: false });
    expect((await readShopifyCharge(db, SHOP, { fetch })).charge).toMatchObject({ plan: "pro", test: false });
  });

  it("an HTTP error throws and is not read as no charge", async () => {
    shop.store.graphqlStatuses = [503];
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await refusal(readShopifyCharge(db, SHOP, { fetch }))).code).toBe("unavailable");
  });

  it("a reply of the wrong shape throws", async () => {
    shop.on("HuiAppSubscriptions", () => ({ currentAppInstallation: { activeSubscriptions: "nope" }, shop: { plan: { partnerDevelopment: true } } }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await refusal(readShopifyCharge(db, SHOP, { fetch }))).code).toBe("unavailable");
  });

  it("a GraphQL error throws", async () => {
    shop.on("HuiAppSubscriptions", () => {
      throw new Error("handler must not run");
    });
    shop.setIntercept((call) =>
      call.kind === "graphql" ? shop.json(200, { errors: [{ message: "Access denied", extensions: { code: "ACCESS_DENIED" } }] }) : undefined,
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await refusal(readShopifyCharge(db, SHOP, { fetch }))).code).toBe("unavailable");
  });
});

describe("cancelShopifyChargeById", () => {
  it("cancel sends the given subscription id and the prorate flag", async () => {
    const sub = shop.addAppSubscription({ name: "HUI Pro" });
    const other = shop.addAppSubscription({ name: "HUI Starter" });
    await install(shop, paying("pro", "month", sub.id));
    await cancelShopifyChargeById(db, SHOP, sub.id, { prorate: false }, { fetch });
    await cancelShopifyChargeById(db, SHOP, other.id, { prorate: true }, { fetch });
    expect(shop.billingCalls("HuiAppSubscriptionCancel").map((c) => c.variables)).toEqual([
      { id: sub.id, prorate: false },
      { id: other.id, prorate: true },
    ]);
    // The stored state is the caller's to refresh.
    expect(await installation()).toMatchObject({ billingStatus: "active", billingSubscriptionId: sub.id });
  });

  it("a userErrors reply is refused", async () => {
    await install(shop, paying("pro", "month"));
    shop.store.userErrors.HuiAppSubscriptionCancel = [{ field: ["id"], message: "Nope secret-detail-7" }];
    const err = await refusal(cancelShopifyChargeById(db, SHOP, SUB_ID, { prorate: false }, { fetch }));
    expect(err.code).toBe("refused");
    expect(err.message).not.toContain("secret-detail-7");
  });
});

describe("cancelAndConfirm", () => {
  const CANCEL_OP = "HuiAppSubscriptionCancel";
  beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));

  it("a cancel Shopify accepts is checked once: no other charge may be active", async () => {
    const sub = shop.addAppSubscription({ name: "HUI Pro" });
    await install(shop, paying("pro", "month", sub.id));
    expect(await cancelAndConfirm(db, SHOP, sub.id, { prorate: false }, { fetch })).toBe("over");
    expect(shop.billingCalls().map((c) => c.operation)).toEqual([CANCEL_OP, "HuiAppSubscriptionsAndStatus"]);
  });

  it("an accepted cancel stands when that check gets no answer", async () => {
    const sub = shop.addAppSubscription({ name: "HUI Pro" });
    await install(shop, paying("pro", "month", sub.id));
    shop.setHook((call) => {
      if (call.operation?.startsWith("HuiAppSubscriptions")) shop.store.graphqlStatuses = [403];
    });
    expect(await cancelAndConfirm(db, SHOP, sub.id, { prorate: false }, { fetch })).toBe("over");
  });

  it("a failed cancel is confirmed only when a read shows the charge is gone", async () => {
    const sub = shop.addAppSubscription({ name: "HUI Pro" });
    await install(shop, paying("pro", "month", sub.id));
    // Refused, and Shopify still has it active.
    shop.store.userErrors[CANCEL_OP] = [{ field: ["id"], message: "no" }];
    expect(await cancelAndConfirm(db, SHOP, sub.id, { prorate: false }, { fetch })).toBe("refused");
    delete shop.store.userErrors[CANCEL_OP];
    // Applied, but no reply: the read shows it gone.
    shop.store.timeoutsAfterApply[CANCEL_OP] = 1;
    expect(await cancelAndConfirm(db, SHOP, sub.id, { prorate: false }, { fetch })).toBe("over");
    // Already cancelled: Shopify accepts it again, and nothing else is active.
    expect(await cancelAndConfirm(db, SHOP, sub.id, { prorate: false }, { fetch })).toBe("over");
    // Refused and the read fails too: unknown.
    shop.store.userErrors[CANCEL_OP] = [{ field: ["id"], message: "no" }];
    shop.setHook((call) => {
      if (call.operation?.startsWith("HuiAppSubscriptions")) shop.store.graphqlStatuses = [403];
    });
    expect(await cancelAndConfirm(db, SHOP, sub.id, { prorate: false }, { fetch })).toBe("unknown");
  });

  it("a cancel Shopify accepts for a charge that another one has replaced is not over: something still bills", async () => {
    const old = shop.addAppSubscription({ name: "HUI Pro", status: "CANCELLED" });
    shop.addAppSubscription({ name: "HUI Agency" });
    await install(shop, paying("pro", "month", old.id));
    expect(await cancelAndConfirm(db, SHOP, old.id, { prorate: false }, { fetch })).toBe("unknown");
    expect(shop.billingCalls(CANCEL_OP)).toHaveLength(1);
  });

  it("Shopify's answers: an unapproved charge can't be cancelled, a cancelled one can again, an unknown one is not found", async () => {
    await install(shop);
    const cancel = (id: string) => cancelShopifyChargeById(db, SHOP, id, { prorate: false }, { fetch }).then(() => "ok", (e: ShopifyChargeError) => e.code);
    for (const status of ["PENDING", "DECLINED"] as const) expect(await cancel(shop.addAppSubscription({ status }).id)).toBe("refused");
    expect(await cancel(shop.addAppSubscription({ status: "CANCELLED" }).id)).toBe("ok");
    expect(await cancel("gid://shopify/AppSubscription/404")).toBe("refused");
  });

  it("a frozen charge is not over", async () => {
    const sub = shop.addAppSubscription({ name: "HUI Pro", status: "FROZEN" });
    await install(shop, paying("pro", "month", sub.id));
    expect(await cancelAndConfirm(db, SHOP, sub.id, { prorate: false }, { fetch })).toBe("unknown");
    expect(await shopifyChargeState(db, SHOP, sub.id, { fetch })).toBe("unknown");
  });

  it("a cancelled charge is not over while another charge is active", async () => {
    const old = shop.addAppSubscription({ name: "HUI Pro", status: "CANCELLED" });
    const next = shop.addAppSubscription({ name: "HUI Agency" });
    await install(shop, paying("pro", "month", old.id));
    expect(await cancelAndConfirm(db, SHOP, old.id, { prorate: false }, { fetch })).toBe("unknown");
    expect(await shopifyChargeState(db, SHOP, old.id, { fetch })).toBe("replaced");
    expect(await shopifyChargeState(db, SHOP, next.id, { fetch })).toBe("active");
    next.status = "CANCELLED";
    expect(await shopifyChargeState(db, SHOP, old.id, { fetch })).toBe("over");
    // Unknown to Shopify counts as over.
    expect(await shopifyChargeState(db, SHOP, "gid://shopify/AppSubscription/404", { fetch })).toBe("over");
  });

  it("still active after a cancel that got no answer is unknown, not refused: it may yet apply", async () => {
    const sub = shop.addAppSubscription({ name: "HUI Pro" });
    await install(shop, paying("pro", "month", sub.id));
    shop.setHook((call) => {
      if (call.operation === CANCEL_OP) shop.store.graphqlStatuses = [403];
    });
    expect(await cancelAndConfirm(db, SHOP, sub.id, { prorate: false }, { fetch })).toBe("unknown");
  });
});

describe("secrets", () => {
  it("no token, subscription id or confirmation URL appears in a thrown message or a log", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    await install(shop, { ...paying("agency", "month"), billingPendingSubscriptionId: "gid://shopify/AppSubscription/27000000009" });
    await link(await site("acct", "a.example"), SHOP);
    const thrown: string[] = [];
    const record = (p: Promise<unknown>) => p.catch((e: unknown) => thrown.push(e instanceof Error ? `${e.name} ${e.message}` : String(e)));

    const confirmationUrl = urlOf(await create({ plan: "pro" }));
    shop.store.userErrors.HuiAppSubscriptionCreate = [{ field: null, message: `bad ${SUB_ID}` }];
    await record(create({ plan: "starter" }));
    delete shop.store.userErrors.HuiAppSubscriptionCreate;
    shop.store.billing.confirmationUrl = () => "https://evil.example/x?signature=leak";
    await record(create({ plan: "starter" }));
    shop.store.graphqlStatuses = [500];
    await record(readShopifyCharge(db, SHOP, { fetch }));
    shop.store.graphqlStatuses = [401, 401];
    await record(cancelShopifyChargeById(db, SHOP, SUB_ID, { prorate: false }, { fetch }));

    const text = [...thrown, ...spies.flatMap((s) => s.mock.calls.flat().map(String))].join("\n");
    expect(thrown.length).toBeGreaterThan(0);
    for (const secret of [shop.store.accessToken, "shpat_", "shprt_", SUB_ID, "27000000009", "AppSubscription", confirmationUrl, "signature", "leak"]) {
      expect(text).not.toContain(secret);
    }
  });
});
