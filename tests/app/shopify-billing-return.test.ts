import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import type { Db } from "@/lib/db/client";
import { connections, runs, shopifyInstallations, sites, user } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";
import { fakeShopify, type FakeShopify } from "../helpers/fake-shopify";

const state = vi.hoisted(() => ({
  db: null as unknown,
  fetch: null as unknown,
  session: vi.fn(async () => null),
  enqueue: vi.fn<(runId: string) => Promise<void>>(async () => {}),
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

import { GET } from "@/app/api/shopify/billing/return/route";

const SHOP = "hui-dev-test.myshopify.com";
let db: Db;
let fake: FakeShopify;
let siteId: string;

beforeEach(async () => {
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("BETTER_AUTH_URL", "https://huiformula.com");
  vi.stubEnv("SHOPIFY_PARTNER_ORG_ID", "1234567");
  vi.stubEnv("SHOPIFY_PARTNER_APP_ID", "7654321");
  vi.stubEnv("SHOPIFY_APP_HANDLE", "hui-seo");
  vi.stubEnv("SHOPIFY_PARTNER_API_TOKEN", "prtapi_fake_partner_token");
  db = await createTestDb();
  state.db = db;
  fake = fakeShopify();
  state.fetch = fake.fetch;
  state.session.mockClear();
  state.enqueue.mockReset().mockResolvedValue(undefined);
  await db.insert(user).values({ id: "acct", name: "A", email: "merchant@example.com", emailVerified: true });
  const [site] = await db.insert(sites).values({ accountId: "acct", url: "https://hui-dev-test.example/", domain: "hui-dev-test.example" }).returning();
  siteId = site.id;
  await db.insert(shopifyInstallations).values({
    shopDomain: SHOP,
    shopGid: "gid://shopify/Shop/1",
    appId: "fake-client-id",
    status: "active",
    installedAt: new Date("2026-12-01T00:00:00Z"),
  });
  await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const welcome = (query: string) => GET(new Request(`https://huiformula.com/api/shopify/billing/return?${query}`));
const stored = async () => (await db.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, SHOP)))[0];
const expectNothingAboutTheStore = async (res: Response) => {
  expect(res.headers.getSetCookie()).toEqual([]);
  expect(res.headers.get("location")).not.toContain("hui-dev-test");
  expect(await res.text()).not.toContain("hui-dev-test");
};

describe("GET /api/shopify/billing/return", () => {
  it("the welcome link trusts no parameter", async () => {
    // A store HUI isn't installed in, or one that only starts with a myshopify domain: the dashboard, no Partner request.
    for (const shop of ["another-store.myshopify.com", `${SHOP}.attacker.com`, "", "not a shop"]) {
      const res = await welcome(`shop=${encodeURIComponent(shop)}&plan_handle=agency&charge_id=1`);
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("https://huiformula.com/dashboard");
    }
    const none = await welcome("plan_handle=agency");
    expect(none.headers.get("location")).toBe("https://huiformula.com/dashboard");
    expect(fake.partnerCalls()).toHaveLength(0);

    // A known store with an invented plan handle and no real subscription: stored as none.
    const res = await welcome(`shop=${SHOP}&plan_handle=agency&charge_id=999`);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://huiformula.com/shopify/link?plan=checked");
    expect(fake.partnerCalls()).toHaveLength(1);
    expect(await stored()).toMatchObject({ billingStatus: "none", billingPlan: null });
    expect(await db.select().from(runs)).toHaveLength(0);
  });

  it("the stored handle is the Partner API's, not the URL's", async () => {
    fake.setSubscription({ handle: "starter", billingPeriod: "ANNUAL" });
    await welcome(`shop=${SHOP}&plan_handle=agency`);
    expect(await stored()).toMatchObject({ billingStatus: "active", billingPlan: "starter", billingInterval: "year" });
  });

  it("an uninstalled store goes to the dashboard", async () => {
    await db.update(shopifyInstallations).set({ status: "uninstalled" });
    const res = await welcome(`shop=${SHOP}`);
    expect(res.headers.get("location")).toBe("https://huiformula.com/dashboard");
    expect(fake.partnerCalls()).toHaveLength(0);
  });

  it("the welcome link re-checks the plan and redirects without a session", async () => {
    // Checked a minute ago as none: the welcome link asks again at once.
    await db.update(shopifyInstallations).set({ billingStatus: "none", billingCheckedAt: new Date(Date.now() - 60_000) });
    fake.setSubscription({ handle: "hui-starter" });
    const res = await welcome(`shop=${SHOP.toUpperCase()}&plan_handle=hui-starter&charge_id=1`);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://huiformula.com/shopify/link?plan=checked");
    expect(await stored()).toMatchObject({ billingStatus: "active", billingPlan: "hui-starter" });
    expect(state.session).not.toHaveBeenCalled();
    await expectNothingAboutTheStore(res);
  });

  it("the welcome link starts a newly paid site's first audit at once", async () => {
    fake.setSubscription({ handle: "hui-starter" });
    await welcome(`shop=${SHOP}`);
    const all = await db.select().from(runs).where(eq(runs.siteId, siteId));
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ type: "audit" });
    expect(state.enqueue).toHaveBeenCalledWith(all[0].id);
    // Once only: a later check that stays active starts nothing more.
    await db.update(shopifyInstallations).set({ billingCheckedAt: new Date(Date.now() - 3600_000) });
    await welcome(`shop=${SHOP}`);
    expect(await db.select().from(runs)).toHaveLength(1);
    expect(state.enqueue).toHaveBeenCalledTimes(1);
  });

  it("concurrent or repeated welcome links make one Partner request per gap", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fake.store.partner.statuses.push(503);
    const all = await Promise.all([welcome(`shop=${SHOP}`), welcome(`shop=${SHOP}`), welcome(`shop=${SHOP}`)]);
    for (const res of all) expect(res.headers.get("location")).toBe("https://huiformula.com/shopify/link?plan=checked");
    // The Partner API failed: an immediate repeat still sends nothing.
    await welcome(`shop=${SHOP}&plan_handle=agency`);
    expect(fake.partnerCalls()).toHaveLength(1);
    expect(await stored()).toMatchObject({ billingStatus: "none" });
  });

  it("a Partner API failure keeps the stored answer and still goes to the link page", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const earlier = new Date(Date.now() - 3600_000);
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "hui-starter", billingCheckedAt: earlier });
    fake.store.partner.statuses.push(503);
    const res = await welcome(`shop=${SHOP}`);
    expect(res.headers.get("location")).toBe("https://huiformula.com/shopify/link?plan=checked");
    expect(await stored()).toMatchObject({ billingStatus: "active", billingPlan: "hui-starter", billingCheckedAt: earlier });
    await expectNothingAboutTheStore(res);
    for (const [line] of error.mock.calls) expect(String(line)).not.toContain("prtapi_");
  });
});
