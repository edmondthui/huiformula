import { createHmac, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, shopifyPlanRemainders, shopifyWebhookEvents, sites } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

const state = vi.hoisted(() => ({ db: null as unknown as Db, fetch: vi.fn(async (): Promise<Response> => new Response("{}", { status: 500 })) }));
vi.mock("@/lib/db/client", () => ({
  get db() {
    return state.db;
  },
}));
// Every outgoing request (an Admin API read) goes through here: a test can see that none was made.
vi.mock("@/lib/crawl/safe-fetch", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/crawl/safe-fetch")>();
  return { ...orig, safeFetch: state.fetch };
});

import { POST } from "@/app/api/shopify/webhooks/route";

const SHOP = "hui-dev-test.myshopify.com";
const SECRET = "shpss_fake_client_secret";
/** Well before HUI's real clock, which dates a delivery without a readable trigger time. */
const INSTALLED = new Date("2026-01-05T10:00:00Z");
const TRIGGERED = "2026-12-16T11:30:00.000Z";
/** A payload with a marker that must never reach a log. */
const body = JSON.stringify({ id: 1, name: "HUI Dev Test", domain: "body-marker.example", myshopify_domain: SHOP });

const sign = (raw: string, secret = SECRET) => createHmac("sha256", secret).update(raw, "utf8").digest("base64");

function headers(over: Record<string, string | null> = {}): Record<string, string> {
  const h: Record<string, string | null> = {
    "content-type": "application/json",
    "x-shopify-hmac-sha256": sign(body),
    "x-shopify-webhook-id": "b7a1c0de-0000-4000-8000-000000000001",
    "x-shopify-topic": "app/uninstalled",
    "x-shopify-shop-domain": SHOP,
    "x-shopify-triggered-at": TRIGGERED,
    "x-shopify-api-version": "2026-10",
    ...over,
  };
  return Object.fromEntries(Object.entries(h).filter((e): e is [string, string] => e[1] !== null));
}

const post = (raw: string, h: Record<string, string>) => POST(new Request("https://huiformula.com/api/shopify/webhooks", { method: "POST", body: raw, headers: h }));
const installation = async () => (await db().select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, SHOP)))[0];
const events = async () => db().select().from(shopifyWebhookEvents);
const db = () => state.db;

beforeEach(async () => {
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("SHOPIFY_CLIENT_ID", "fake-client-id");
  vi.stubEnv("SHOPIFY_CLIENT_SECRET", SECRET);
  state.db = await createTestDb();
  await state.db.insert(shopifyInstallations).values({
    shopDomain: SHOP,
    appId: "fake-client-id",
    status: "active",
    accessEnc: "sealed-access",
    refreshEnc: "sealed-refresh",
    installedAt: INSTALLED,
    billingStatus: "active",
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/shopify/webhooks", () => {
  it("bad signature is 401 and changes nothing", async () => {
    const before = await installation();
    const wrong = await post(body, headers({ "x-shopify-hmac-sha256": sign(body, "shpss_someone_else") }));
    expect(wrong.status).toBe(401);
    // Checked before anything else: a forged request without the other headers is 401 too.
    const bare = await post(body, { "x-shopify-hmac-sha256": "AAAA" });
    expect(bare.status).toBe(401);
    const unsigned = await post(body, headers({ "x-shopify-hmac-sha256": null }));
    expect(unsigned.status).toBe(401);
    expect(await installation()).toEqual(before);
    expect(await events()).toEqual([]);
  });

  it("a bad signature grants nothing: no remainder for an uninstall that was never verified", async () => {
    const end = new Date(Date.now() + 20 * 86_400_000);
    await db().update(shopifyInstallations).set({ billingPlan: "pro", billingInterval: "month", billingPeriodEnd: end });
    const [site] = await db().insert(sites).values({ accountId: "acct", url: "https://store.example/", domain: "store.example" }).returning();
    await db().insert(connections).values({ siteId: site.id, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] });
    const wrong = await post(body, headers({ "x-shopify-hmac-sha256": sign(body, "shpss_someone_else") }));
    expect(wrong.status).toBe(401);
    expect(await db().select().from(shopifyPlanRemainders)).toEqual([]);
    expect(await installation()).toMatchObject({ status: "active" });
    // The same delivery, signed: the account keeps the stored plan to the stored end.
    expect((await post(body, headers())).status).toBe(200);
    expect(await db().select().from(shopifyPlanRemainders)).toMatchObject([{ accountId: "acct", plan: "pro", endsAt: end }]);
  });

  it("a signed body with its own tier and end date is ignored: the remainder comes from HUI's stored row", async () => {
    state.fetch.mockClear();
    const end = new Date(Date.now() + 20 * 86_400_000);
    await db().update(shopifyInstallations).set({ billingPlan: "pro", billingInterval: "month", billingPeriodEnd: end });
    const [site] = await db().insert(sites).values({ accountId: "acct", url: "https://store.example/", domain: "store.example" }).returning();
    await db().insert(connections).values({ siteId: site.id, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] });
    const far = "2099-01-01T00:00:00Z";
    const raw = JSON.stringify({ myshopify_domain: SHOP, plan: "agency", current_period_end: far, currentPeriodEnd: far, billing_on: far, app_subscription: { name: "HUI Agency", status: "ACTIVE", current_period_end: far } });
    expect((await post(raw, headers({ "x-shopify-hmac-sha256": sign(raw) }))).status).toBe(200);
    expect(await db().select().from(shopifyPlanRemainders)).toMatchObject([{ accountId: "acct", plan: "pro", interval: "month", endsAt: end }]);
    expect(state.fetch).not.toHaveBeenCalled();
  });

  it("a bad signature on a plan update is refused and no request is made", async () => {
    state.fetch.mockClear();
    const raw = JSON.stringify({ app_subscription: { status: "ACTIVE", name: "HUI Agency", admin_graphql_api_id: "gid://shopify/AppSubscription/1" } });
    const h = headers({ "x-shopify-topic": "app_subscriptions/update", "x-shopify-hmac-sha256": sign(raw, "shpss_someone_else") });
    const before = await installation();
    expect((await post(raw, h)).status).toBe(401);
    expect(state.fetch).not.toHaveBeenCalled();
    expect(await installation()).toEqual(before);
    expect(await events()).toEqual([]);
  });

  it("a valid uninstall is 200", async () => {
    const res = await post(body, headers());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(await installation()).toMatchObject({ status: "uninstalled", accessEnc: "", refreshEnc: null, billingStatus: "none", uninstalledAt: new Date(TRIGGERED) });
    // A retry of the same delivery is acknowledged without being handled again.
    expect((await post(body, headers())).status).toBe(200);
    expect(await events()).toHaveLength(1);
  });

  it("the shop domain header is normalised", async () => {
    expect((await post(body, headers({ "x-shopify-shop-domain": "  HUI-Dev-Test.myshopify.com " }))).status).toBe(200);
    expect(await installation()).toMatchObject({ status: "uninstalled" });
  });

  it("an unreadable trigger time is not a 400", async () => {
    for (const triggered of ["yesterday", null]) {
      const res = await post(body, headers({ "x-shopify-triggered-at": triggered, "x-shopify-webhook-id": `id-${String(triggered)}` }));
      expect(res.status).toBe(200);
    }
    expect((await installation()).status).toBe("uninstalled");
  });

  it("a body signed for different bytes is 401", async () => {
    const reserialised = JSON.stringify(JSON.parse(body), null, 2);
    expect(reserialised).not.toBe(body);
    expect((await post(reserialised, headers())).status).toBe(401);
    expect(await installation()).toMatchObject({ status: "active" });
    expect(await events()).toEqual([]);
  });

  it("a missing delivery id is 400", async () => {
    expect((await post(body, headers({ "x-shopify-webhook-id": null }))).status).toBe(400);
    expect((await post(body, headers({ "x-shopify-webhook-id": "" }))).status).toBe(400);
    expect((await post(body, headers({ "x-shopify-topic": null }))).status).toBe(400);
    expect((await post(body, headers({ "x-shopify-shop-domain": null }))).status).toBe(400);
    expect((await post(body, headers({ "x-shopify-shop-domain": "hui-dev-test.myshopify.com.attacker.example" }))).status).toBe(400);
    expect(await installation()).toMatchObject({ status: "active" });
    expect(await events()).toEqual([]);
  });

  it("a handler error is 500", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // The delivery id is recorded, then the uninstall's transaction fails: the handler releases the id.
    vi.spyOn(state.db, "transaction").mockImplementationOnce(() => {
      throw Object.assign(new Error(`update failed for ${body}`), { name: "DbDownError" });
    });
    const res = await post(body, headers());
    expect(res.status).toBe(500);
    expect(await installation()).toMatchObject({ status: "active" });
    expect(await events()).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
    const line = String(error.mock.calls[0][0]);
    expect(line).toContain("DbDownError");
    expect(line).toContain("app/uninstalled");
    expect(line).toContain(SHOP);
    expect(line).not.toContain("body-marker");
    expect(line).not.toContain(SECRET);
    // Shopify's retry is handled.
    expect((await post(body, headers())).status).toBe(200);
    expect(await installation()).toMatchObject({ status: "uninstalled" });
  });

  it("the signature is checked over the raw bytes, not a decoded string", async () => {
    // A byte that isn't valid UTF-8 (decoding would replace it and break the signature).
    const raw = Buffer.concat([Buffer.from('{"note":"'), Buffer.from([0xff]), Buffer.from('"}')]);
    const signature = createHmac("sha256", SECRET).update(raw).digest("base64");
    const res = await POST(
      new Request("https://huiformula.com/api/shopify/webhooks", { method: "POST", body: raw, headers: headers({ "x-shopify-hmac-sha256": signature }) }),
    );
    expect(res.status).toBe(200);
    expect(await installation()).toMatchObject({ status: "uninstalled" });
  });

  it("is 500 when the app is not configured", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubEnv("SHOPIFY_CLIENT_SECRET", "");
    expect((await post(body, headers())).status).toBe(500);
    expect(await installation()).toMatchObject({ status: "active" });
  });
});
