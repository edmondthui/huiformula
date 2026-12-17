import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import type { Db } from "@/lib/db/client";
import { getAccountEntitlementById } from "@/lib/billing/entitlement";
import { encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import { IN_LOCK_STRIPE_OPTIONS } from "@/lib/billing/checkout";
import { connections, runs, shopifyInstallations, shopifyPlanRemainders, sites, subscriptions, user } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";
import { fakeShopify, type FakeShopify } from "../helpers/fake-shopify";

const state = vi.hoisted(() => ({
  db: null as unknown,
  fetch: null as unknown,
  session: vi.fn<(h: Headers) => Promise<{ id: string; email: string; emailVerified: boolean } | null>>(async () => null),
  enqueue: vi.fn<(runId: string) => Promise<void>>(async () => {}),
  billingConfigured: false,
  stripeUpdate: vi.fn(async (id: string, params: { cancel_at_period_end: boolean }) => ({ id, cancel_at_period_end: params.cancel_at_period_end, cancel_at: null })),
  sendEmail: vi.fn<(e: { to: string; subject: string; html: string }) => Promise<void>>(async () => {}),
}));
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: state.session }));
vi.mock("@/lib/crawl/safe-fetch", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/crawl/safe-fetch")>();
  return { ...orig, safeFetch: ((url, init) => (state.fetch as FetchLike)(url, init)) as FetchLike };
});
vi.mock("@/lib/free-audit/enqueue", () => ({
  enqueueAuditRunFromWeb: (runId: string) => state.enqueue(runId),
  getDailyTokenCap: () => 10_000_000,
}));

vi.mock("@/lib/billing/stripe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/billing/stripe")>()),
  isBillingConfigured: () => state.billingConfigured,
  getStripe: () => ({ subscriptions: { update: state.stripeUpdate } }),
}));
vi.mock("@/lib/email/send", () => ({ sendEmail: state.sendEmail }));

import { GET } from "@/app/api/shopify/billing/return/route";

const SHOP = "hui-dev-test.myshopify.com";
let db: Db;
let fake: FakeShopify;
let siteId: string;

beforeEach(async () => {
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("BETTER_AUTH_URL", "https://huiformula.com");
  db = await createTestDb();
  state.db = db;
  fake = fakeShopify();
  vi.stubEnv("SHOPIFY_CLIENT_ID", fake.store.clientId);
  vi.stubEnv("SHOPIFY_CLIENT_SECRET", fake.store.clientSecret);
  state.fetch = fake.fetch;
  state.session.mockReset().mockResolvedValue(null);
  state.enqueue.mockReset().mockResolvedValue(undefined);
  state.billingConfigured = false;
  state.stripeUpdate.mockClear();
  state.sendEmail.mockReset().mockResolvedValue(undefined);
  await db.insert(user).values([
    { id: "acct", name: "A", email: "merchant@example.com", emailVerified: true },
    { id: "intruder", name: "I", email: "intruder@example.com", emailVerified: true },
  ]);
  const [site] = await db.insert(sites).values({ accountId: "acct", url: "https://hui-dev-test.example/", domain: "hui-dev-test.example" }).returning();
  siteId = site.id;
  await db.insert(shopifyInstallations).values({
    shopDomain: SHOP,
    shopGid: "gid://shopify/Shop/1",
    appId: fake.store.clientId,
    status: "active",
    installedAt: new Date("2026-12-01T00:00:00Z"),
    accessEnc: encryptSecret(fake.store.accessToken, SECRET_CONTEXT.shopifyAccessToken(SHOP)),
    refreshEnc: encryptSecret(fake.store.refreshToken, SECRET_CONTEXT.shopifyRefreshToken(SHOP)),
    tokenExpiresAt: new Date(Date.now() + 30 * 86_400_000),
    refreshExpiresAt: new Date(Date.now() + 80 * 86_400_000),
  });
  await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const welcome = (query: string) => GET(new Request(`https://huiformula.com/api/shopify/billing/return?${query}`));
const stored = async () => (await db.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, SHOP)))[0];
const reads = () => fake.graphqlCalls().filter((c) => c.operation?.startsWith("HuiAppSubscriptions"));
const signedIn = (id: string) => state.session.mockResolvedValue({ id, email: `${id}@example.com`, emailVerified: true });
const expectNothingAboutTheStore = async (res: Response) => {
  expect(res.headers.getSetCookie()).toEqual([]);
  expect(res.headers.get("location")).not.toContain("hui-dev-test");
  expect(await res.text()).not.toContain("hui-dev-test");
};

describe("GET /api/shopify/billing/return", () => {
  it("an unknown or uninstalled shop goes to the dashboard without a request", async () => {
    for (const shop of ["another-store.myshopify.com", `${SHOP}.attacker.com`, "", "not a shop"]) {
      const res = await welcome(`shop=${encodeURIComponent(shop)}&charge_id=1`);
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("https://huiformula.com/dashboard");
    }
    expect((await welcome("charge_id=1")).headers.get("location")).toBe("https://huiformula.com/dashboard");
    await db.update(shopifyInstallations).set({ status: "uninstalled" });
    expect((await welcome(`shop=${SHOP}`)).headers.get("location")).toBe("https://huiformula.com/dashboard");
    expect(fake.calls).toHaveLength(0);
  });

  it("charge_id and an invented plan change nothing: only the Admin API answer is stored", async () => {
    // No charge in Shopify: whatever the URL says, stored as none.
    const res = await welcome(`shop=${SHOP}&charge_id=29000000001&plan=agency&plan_handle=agency&interval=year`);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://huiformula.com/shopify/link?plan=checked");
    expect(reads()).toHaveLength(1);
    expect(await stored()).toMatchObject({ billingStatus: "none", billingPlan: null, billingSubscriptionId: null });
    expect(await db.select().from(shopifyPlanRemainders)).toEqual([]);
    expect(await db.select().from(runs)).toHaveLength(0);

    // A Starter charge in Shopify: Starter is stored, not the URL's Agency.
    const sub = fake.addAppSubscription({ name: "HUI Starter (annual)", amount: "490.0", interval: "ANNUAL" });
    await db.update(shopifyInstallations).set({ billingAttemptedAt: null, billingCheckedAt: null });
    await welcome(`shop=${SHOP}&charge_id=1&plan=agency`);
    expect(await stored()).toMatchObject({ billingStatus: "active", billingPlan: "starter", billingInterval: "year", billingSubscriptionId: sub.id });
    // The read sent nothing from the URL.
    for (const call of reads()) expect(JSON.stringify(call.variables ?? {})).not.toContain("agency");
  });

  it("the signed-in owner goes to the billing page; anyone else to the link page", async () => {
    fake.addAppSubscription({ name: "HUI Pro", amount: "129.0" });
    signedIn("acct");
    const res = await welcome(`shop=${SHOP}`);
    expect(res.headers.get("location")).toBe("https://huiformula.com/dashboard/billing?plan=checked");
    await expectNothingAboutTheStore(res);

    state.session.mockResolvedValue(null);
    const anon = await welcome(`shop=${SHOP}`);
    expect(anon.headers.get("location")).toBe("https://huiformula.com/shopify/link?plan=checked");
    await expectNothingAboutTheStore(anon);
  });

  it("someone else's shop gives the caller nothing", async () => {
    fake.addAppSubscription({ name: "HUI Agency", amount: "279.0" });
    signedIn("intruder");
    const res = await welcome(`shop=${SHOP}&charge_id=1`);
    expect(res.headers.get("location")).toBe("https://huiformula.com/shopify/link?plan=checked");
    expect(await getAccountEntitlementById(db, "intruder")).toMatchObject({ source: "none" });
    // The store's own account has what Shopify says.
    expect(await getAccountEntitlementById(db, "acct")).toMatchObject({ source: "shopify", plan: "agency" });
    await expectNothingAboutTheStore(res);
  });

  it("the return link starts a newly paid site's first audit at once", async () => {
    fake.addAppSubscription({ name: "HUI Starter", amount: "49.0" });
    await welcome(`shop=${SHOP}`);
    const all = await db.select().from(runs).where(eq(runs.siteId, siteId));
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ type: "audit" });
    expect(state.enqueue).toHaveBeenCalledWith(all[0].id);
    await db.update(shopifyInstallations).set({ billingCheckedAt: new Date(Date.now() - 3600_000), billingAttemptedAt: null });
    await welcome(`shop=${SHOP}`);
    expect(await db.select().from(runs)).toHaveLength(1);
    expect(state.enqueue).toHaveBeenCalledTimes(1);
  });

  it("two calls inside the gap make one request", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fake.store.graphqlStatuses = [503];
    const all = await Promise.all([welcome(`shop=${SHOP}`), welcome(`shop=${SHOP}`)]);
    for (const res of all) expect(res.headers.get("location")).toBe("https://huiformula.com/shopify/link?plan=checked");
    // The read failed: an immediate repeat still sends nothing.
    await welcome(`shop=${SHOP}&charge_id=1`);
    expect(fake.graphqlCalls()).toHaveLength(1);
    expect(await stored()).toMatchObject({ billingStatus: "none" });
  });

  it("an Admin API failure keeps the stored answer and still redirects", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const earlier = new Date(Date.now() - 3600_000);
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "starter", billingCheckedAt: earlier });
    fake.store.graphqlStatuses = [503];
    const res = await welcome(`shop=${SHOP}`);
    expect(res.headers.get("location")).toBe("https://huiformula.com/shopify/link?plan=checked");
    expect(await stored()).toMatchObject({ billingStatus: "active", billingPlan: "starter", billingCheckedAt: earlier });
    await expectNothingAboutTheStore(res);
    for (const args of error.mock.calls) expect(args.map(String).join(" ")).not.toContain("shpat_");
  });

  it("a Shopify charge on the card plan's tier ends the card plan at its period end", async () => {
    await db.insert(subscriptions).values({ id: "sub_card", accountId: "acct", status: "active", plan: "pro", interval: "month", currentPeriodEnd: new Date("2099-03-05T12:00:00Z") });
    fake.addAppSubscription({ name: "HUI Pro", amount: "129.0" });

    // Billing not configured: nothing is asked of Stripe.
    await welcome(`shop=${SHOP}`);
    expect(state.stripeUpdate).not.toHaveBeenCalled();

    state.billingConfigured = true;
    signedIn("acct");
    const res = await welcome(`shop=${SHOP}`);
    expect(res.headers.get("location")).toBe("https://huiformula.com/dashboard/billing?plan=checked");
    expect(state.stripeUpdate).toHaveBeenCalledExactlyOnceWith("sub_card", { cancel_at_period_end: true }, IN_LOCK_STRIPE_OPTIONS);
    expect((await db.select().from(subscriptions))[0]).toMatchObject({ cancelAtPeriodEnd: true });
    expect(state.sendEmail).toHaveBeenCalledTimes(1);
    expect(state.sendEmail.mock.calls[0][0].html).not.toContain("merchant@example.com");
  });

  it("a failed card plan check still redirects and logs the error name and shop only", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await db.insert(subscriptions).values({ id: "sub_card", accountId: "acct", status: "active", plan: "starter", interval: "month" });
    fake.addAppSubscription({ name: "HUI Pro", amount: "129.0" });
    state.billingConfigured = true;
    class StripeConnectionError extends Error {
      override name = "StripeConnectionError";
    }
    state.stripeUpdate.mockRejectedValueOnce(new StripeConnectionError("secret detail"));
    signedIn("acct");
    const res = await welcome(`shop=${SHOP}`);
    expect(res.headers.get("location")).toBe("https://huiformula.com/dashboard/billing?plan=checked");
    const logged = error.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
    expect(logged).toContain(`card plan check failed (StripeConnectionError) for ${SHOP}`);
    expect(logged).not.toContain("secret detail");
    expect((await db.select().from(subscriptions))[0]).toMatchObject({ cancelAtPeriodEnd: false });
  });
});
