import { createHmac, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import { markUninstalled, saveInstallation } from "@/lib/connectors/shopify-installation";
import {
  openShopifyState,
  openStorePass,
  SHOPIFY_PASS_COOKIE,
  SHOPIFY_STATE_COOKIE,
  type ShopifyTokens,
} from "@/lib/connectors/shopify-oauth";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, sites } from "@/lib/db/schema";
import { SHOPIFY_TYPES } from "@/lib/connectors/shopify";
import { createTestDb } from "../helpers/db";
import { fakeShopify, type FakeShopify } from "../helpers/fake-shopify";

const state = vi.hoisted(() => ({
  db: null as unknown,
  fetch: null as unknown,
  session: vi.fn(async () => null),
}));
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: state.session }));
// Every Shopify request goes to the fake store (no network).
vi.mock("@/lib/crawl/safe-fetch", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/crawl/safe-fetch")>();
  return { ...orig, safeFetch: ((url, init) => (state.fetch as FetchLike)(url, init)) as FetchLike };
});

import { GET } from "@/app/api/shopify/install/route";

const SHOP = "hui-dev-test.myshopify.com";
let db: Db;
let shop: FakeShopify;

beforeEach(async () => {
  vi.unstubAllEnvs();
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("BETTER_AUTH_URL", "https://huiformula.com");
  db = await createTestDb();
  state.db = db;
  shop = fakeShopify();
  state.fetch = shop.fetch;
  state.session.mockClear();
  vi.stubEnv("SHOPIFY_CLIENT_ID", shop.store.clientId);
  vi.stubEnv("SHOPIFY_CLIENT_SECRET", shop.store.clientSecret);
});

/** A query signed as Shopify signs the App URL request. */
function signed(params: Record<string, string>, secret = shop.store.clientSecret): URLSearchParams {
  const q = new URLSearchParams(params);
  const message = [...q.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  q.set("hmac", createHmac("sha256", secret).update(message).digest("hex"));
  return q;
}
const installQuery = (over: Record<string, string> = {}) =>
  signed({ shop: SHOP, host: "YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvaHVpLWRldi10ZXN0", timestamp: String(Math.floor(Date.now() / 1000)), ...over });
const call = (q: URLSearchParams) => GET(new Request(`https://huiformula.com/api/shopify/install?${q}`));

const cookieOf = (res: Response, name: string): { value: string; raw: string } | null => {
  const all = res.headers.getSetCookie();
  const raw = all.find((c) => c.startsWith(`${name}=`));
  return raw ? { value: decodeURIComponent(raw.slice(name.length + 1).split(";")[0]), raw } : null;
};

async function install(now = new Date()) {
  const tokens: ShopifyTokens = {
    accessToken: shop.store.accessToken,
    refreshToken: shop.store.refreshToken,
    scope: shop.store.scope,
    scopes: shop.store.scope.split(","),
    accessExpiresAt: new Date(now.getTime() + 3600_000),
    refreshExpiresAt: new Date(now.getTime() + 90 * 86400_000),
  };
  const r = await saveInstallation(db, { shop: SHOP, tokens, appId: shop.store.clientId }, shop.fetch, now);
  if (!r.ok) throw new Error(r.error);
  return r.installedAt;
}

describe("GET /api/shopify/install", () => {
  it("in production without BETTER_AUTH_URL it answers 503 and never trusts the Host header", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BETTER_AUTH_URL", "");
    const res = await call(installQuery());
    expect(res.status).toBe(503);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(shop.calls).toHaveLength(0);
  });

  it("a new store goes straight to Shopify's authorize page with a state cookie and no HTML", async () => {
    const res = await call(installQuery());
    expect(res.status).toBe(303);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type") ?? "").not.toContain("html");
    expect(await res.text()).not.toMatch(/<html|<body/i);
    const location = new URL(res.headers.get("location")!);
    expect(location.origin).toBe(`https://${SHOP}`);
    expect(location.pathname).toBe("/admin/oauth/authorize");
    expect(location.searchParams.get("client_id")).toBe(shop.store.clientId);
    expect(location.searchParams.get("scope")).toBe("write_products,write_content,write_files");
    expect(location.searchParams.get("redirect_uri")).toBe("https://huiformula.com/api/shopify/callback");
    const cookie = cookieOf(res, SHOPIFY_STATE_COOKIE)!;
    expect(cookie.raw).toMatch(/HttpOnly/i);
    expect(cookie.raw).toMatch(/SameSite=lax/i);
    expect(cookie.raw).toMatch(/Path=\/api\/shopify/);
    expect(cookie.raw).toMatch(/Max-Age=600/);
    const opened = openShopifyState(cookie.value);
    expect(opened).toMatchObject({ shop: SHOP });
    expect(location.searchParams.get("state")).toBe(opened!.nonce);
    expect(cookieOf(res, SHOPIFY_PASS_COOKIE)).toBeNull();
    expect(shop.calls).toHaveLength(0);
    expect(await db.select().from(shopifyInstallations)).toHaveLength(0);
  });

  it("install for an uninstalled store goes to Shopify's authorize page", async () => {
    await install(new Date(Date.now() - 60_000));
    await markUninstalled(db, SHOP, new Date());
    const res = await call(installQuery());
    expect(res.status).toBe(303);
    expect(new URL(res.headers.get("location")!).pathname).toBe("/admin/oauth/authorize");
    expect(cookieOf(res, SHOPIFY_STATE_COOKIE)).not.toBeNull();
    expect(cookieOf(res, SHOPIFY_PASS_COOKIE)).toBeNull();
  });

  it("a store whose token Shopify rejects goes to Shopify's authorize page", async () => {
    await install();
    shop.store.rejectTokenRequests = true;
    shop.expireAccessToken();
    const res = await call(installQuery());
    expect(new URL(res.headers.get("location")!).pathname).toBe("/admin/oauth/authorize");
    expect(cookieOf(res, SHOPIFY_PASS_COOKIE)).toBeNull();
  });

  it("an installed store with a working token skips OAuth and gets a store pass", async () => {
    const installedAt = await install();
    shop.calls.length = 0;
    const res = await call(installQuery());
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://huiformula.com/shopify/link");
    const pass = cookieOf(res, SHOPIFY_PASS_COOKIE)!;
    expect(pass.raw).toMatch(/HttpOnly/i);
    expect(pass.raw).toMatch(/SameSite=lax/i);
    expect(pass.raw).toMatch(/Path=\/;/);
    expect(pass.raw).toMatch(/Max-Age=3600/);
    expect(openStorePass(pass.value)).toMatchObject({ shop: SHOP, installedAt: installedAt.getTime() });
    expect(cookieOf(res, SHOPIFY_STATE_COOKIE)).toBeNull();
    expect(shop.tokenCalls()).toHaveLength(0);
    expect(shop.graphqlCalls().map((c) => c.operation)).toEqual(["HuiShopCheck"]);
  });

  it("a link stuck in error while the installation works is healed when the store opens HUI (M2)", async () => {
    await install();
    const [site] = await db.insert(sites).values({ accountId: "acc1", url: "https://hui-dev-test.example/", domain: "hui-dev-test.example" }).returning();
    await db.insert(connections).values({ siteId: site.id, platform: "shopify", status: "error", lastError: "Shopify didn't accept HUI's request.", shopDomain: SHOP, secretEnc: "", capabilities: [] });
    const res = await call(installQuery());
    expect(res.headers.get("location")).toBe("https://huiformula.com/shopify/link");
    const [conn] = await db.select().from(connections).where(eq(connections.siteId, site.id));
    expect(conn).toMatchObject({ status: "active", lastError: null, capabilities: SHOPIFY_TYPES });
  });

  it("a disconnected link is not brought back by opening HUI (that needs a store pass and the link page)", async () => {
    await install();
    const [site] = await db.insert(sites).values({ accountId: "acc1", url: "https://hui-dev-test.example/", domain: "hui-dev-test.example" }).returning();
    await db.insert(connections).values({ siteId: site.id, platform: "shopify", status: "disconnected", shopDomain: SHOP, secretEnc: "", capabilities: [] });
    await call(installQuery());
    const [conn] = await db.select().from(connections).where(eq(connections.siteId, site.id));
    expect(conn.status).toBe("disconnected");
  });

  it("install with a bad hmac is 400 and sets no cookie", async () => {
    await install();
    shop.calls.length = 0;
    const tampered = installQuery();
    tampered.set("shop", "evil.myshopify.com");
    const forged = signed({ shop: SHOP, timestamp: String(Math.floor(Date.now() / 1000)) }, "not-the-secret");
    const noHmac = installQuery();
    noHmac.delete("hmac");
    for (const q of [tampered, forged, noHmac]) {
      const res = await call(q);
      expect(res.status).toBe(400);
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(res.headers.get("location")).toBeNull();
    }
    expect(shop.calls).toHaveLength(0);
  });

  it("a signed request for a shop that isn't a myshopify domain, or an old one, is 400", async () => {
    const stale = String(Math.floor(Date.now() / 1000) - 600);
    for (const q of [installQuery({ shop: "hui-dev-test.myshopify.com.attacker.com" }), installQuery({ timestamp: stale }), installQuery({ timestamp: "" })]) {
      const res = await call(q);
      expect(res.status).toBe(400);
      expect(res.headers.getSetCookie()).toEqual([]);
    }
    expect(shop.calls).toHaveLength(0);
  });

  it("is 503 when the app isn't configured", async () => {
    vi.stubEnv("SHOPIFY_CLIENT_SECRET", "");
    const res = await call(installQuery());
    expect(res.status).toBe(503);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("install never reads the HUI session", async () => {
    await call(installQuery());
    await install();
    await call(installQuery());
    expect(state.session).not.toHaveBeenCalled();
    const [row] = await db.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, SHOP));
    expect(row.status).toBe("active");
  });
});
