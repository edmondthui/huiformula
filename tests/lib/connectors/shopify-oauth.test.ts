import { createHmac, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import { ConnectorError } from "@/lib/connectors/types";
import {
  buildShopifyAuthorizeUrl,
  exchangeShopifyCode,
  isFreshShopifyTimestamp,
  isShopDomain,
  normalizeShop,
  missingScopes,
  openShopifyState,
  openStorePass,
  parseScopes,
  refreshShopifyTokens,
  sealShopifyState,
  sealStorePass,
  shopifyApp,
  shopifyRedirectUri,
  verifyQueryHmac,
  verifyWebhookHmac,
} from "@/lib/connectors/shopify-oauth";

const SHOP = "hui-dev-test.myshopify.com";
const APP = { clientId: "client-id-1", clientSecret: "shpss_topsecret" };

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("HUI_MASTER_KEY_CURRENT_KID", "");
  vi.stubEnv("HUI_MASTER_KEYS", "");
  vi.stubEnv("HUI_MASTER_KEY_K1", "");
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("isShopDomain", () => {
  it("accepts a myshopify domain and nothing else", () => {
    expect(isShopDomain("hui-dev-test.myshopify.com")).toBe(true);
    expect(isShopDomain("A1.myshopify.com")).toBe(true);
    expect(isShopDomain("example.com")).toBe(false);
    expect(isShopDomain("-a.myshopify.com")).toBe(false);
    expect(isShopDomain("a.b.myshopify.com")).toBe(false);
  });

  it("rejects a shop that only starts with a myshopify domain", () => {
    for (const s of [
      "a.myshopify.com.attacker.com",
      "a.myshopify.com/x@evil.com",
      "https://a.myshopify.com",
      "a.myshopify.com\n",
      "",
      `${"a".repeat(300)}.myshopify.com`,
    ]) {
      expect(isShopDomain(s)).toBe(false);
    }
  });
});

describe("query signature", () => {
  const secret = "shpss_topsecret";
  const base = { shop: SHOP, timestamp: "1700000000", host: "YWRtaW4", embedded: "1" };
  const sign = (p: Record<string, string>) =>
    createHmac("sha256", secret)
      .update(
        Object.keys(p)
          .sort()
          .map((k) => `${k}=${p[k]}`)
          .join("&"),
      )
      .digest("hex");

  it("verifies Shopify's documented query signature", () => {
    const params = new URLSearchParams({ ...base, hmac: sign(base) });
    expect(verifyQueryHmac(params, secret)).toBe(true);
    // order of the query string does not matter
    const shuffled = new URLSearchParams([...Object.entries({ ...base, hmac: sign(base) })].reverse());
    expect(verifyQueryHmac(shuffled, secret)).toBe(true);
  });

  it("rejects a tampered query", () => {
    const hmac = sign(base);
    expect(verifyQueryHmac(new URLSearchParams({ ...base, shop: "evil.myshopify.com", hmac }), secret)).toBe(false);
    expect(verifyQueryHmac(new URLSearchParams(base), secret)).toBe(false);
    expect(verifyQueryHmac(new URLSearchParams({ ...base, hmac: hmac.slice(0, 10) }), secret)).toBe(false);
    expect(verifyQueryHmac(new URLSearchParams({ ...base, hmac }), "another-secret")).toBe(false);
    expect(verifyQueryHmac(new URLSearchParams({ ...base, hmac }), "")).toBe(false);
  });
});

describe("webhook signature", () => {
  it("verifies and rejects a webhook body signature", () => {
    const body = '{"shop_domain":"hui-dev-test.myshopify.com"}';
    const good = createHmac("sha256", APP.clientSecret).update(body).digest("base64");
    expect(verifyWebhookHmac(body, good, APP.clientSecret)).toBe(true);
    expect(verifyWebhookHmac(body + " ", good, APP.clientSecret)).toBe(false);
    expect(verifyWebhookHmac(body, null, APP.clientSecret)).toBe(false);
    expect(verifyWebhookHmac(body, good.slice(0, 8), APP.clientSecret)).toBe(false);
    expect(verifyWebhookHmac(body, good, "other")).toBe(false);
  });
});

describe("sealed cookies", () => {
  it("state opens only with the right key, unexpired", () => {
    const { cookie, nonce } = sealShopifyState(SHOP, 1_000);
    expect(openShopifyState(cookie, 2_000)).toMatchObject({ shop: SHOP, nonce });
    expect(openShopifyState(cookie, 1_000 + 10 * 60 * 1000)).toBeNull();
    expect(openShopifyState(undefined)).toBeNull();
    expect(openShopifyState("nonsense")).toBeNull();
    vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
    expect(openShopifyState(cookie, 2_000)).toBeNull();
  });

  it("a store pass does not open as a state cookie, nor a state as a pass", () => {
    const pass = sealStorePass({ shop: SHOP, installedAt: 5 }, 1_000);
    const { cookie: state } = sealShopifyState(SHOP, 1_000);
    expect(openStorePass(pass, 2_000)).toMatchObject({ shop: SHOP, installedAt: 5 });
    expect(openShopifyState(pass, 2_000)).toBeNull();
    expect(openStorePass(state, 2_000)).toBeNull();
  });

  it("an expired store pass does not open", () => {
    const pass = sealStorePass({ shop: SHOP, installedAt: 5 }, 1_000);
    expect(openStorePass(pass, 1_000 + 60 * 60 * 1000)).toBeNull();
  });
});

describe("authorize URL and app config", () => {
  it("builds the authorize URL for a valid shop only", () => {
    const redirect = shopifyRedirectUri("https://app.example.com/");
    expect(redirect).toBe("https://app.example.com/api/shopify/callback");
    const u = new URL(buildShopifyAuthorizeUrl(SHOP, "cid", redirect, "n1"));
    expect(u.origin + u.pathname).toBe(`https://${SHOP}/admin/oauth/authorize`);
    expect(u.searchParams.get("scope")).toBe("write_products,write_content,write_files");
    expect(u.searchParams.get("state")).toBe("n1");
    expect(u.searchParams.get("redirect_uri")).toBe(redirect);
    expect(() => buildShopifyAuthorizeUrl("a.myshopify.com.evil.com", "cid", redirect, "n")).toThrow(ConnectorError);
  });

  it("reads the app credentials from the environment, null when either is unset", () => {
    vi.stubEnv("SHOPIFY_CLIENT_ID", "");
    vi.stubEnv("SHOPIFY_CLIENT_SECRET", "s");
    expect(shopifyApp()).toBeNull();
    vi.stubEnv("SHOPIFY_CLIENT_ID", "i");
    expect(shopifyApp()).toEqual({ clientId: "i", clientSecret: "s" });
  });
});

describe("token calls", () => {
  const now = new Date("2026-12-15T10:00:00Z");
  const granted = {
    access_token: "shpat_new",
    scope: "write_products,write_content,write_files",
    expires_in: 3600,
    refresh_token: "shprt_new",
    refresh_token_expires_in: 7_776_000,
  };

  it("code exchange sends expiring=1 and never puts the secret in a thrown message", async () => {
    const calls: { url: string; body: URLSearchParams; method?: string }[] = [];
    const ok: FetchLike = async (url, init) => {
      calls.push({ url, body: new URLSearchParams(init?.body), method: init?.method });
      return json(granted);
    };
    const t = await exchangeShopifyCode(SHOP, "the-code", APP, ok, now);
    expect(calls[0].url).toBe(`https://${SHOP}/admin/oauth/access_token`);
    expect(calls[0].method).toBe("POST");
    expect(Object.fromEntries(calls[0].body)).toEqual({
      client_id: APP.clientId,
      client_secret: APP.clientSecret,
      code: "the-code",
      expiring: "1",
    });
    expect(t).toEqual({
      accessToken: "shpat_new",
      refreshToken: "shprt_new",
      scope: "write_products,write_content,write_files",
      scopes: ["write_products", "write_content", "write_files"],
      accessExpiresAt: new Date(now.getTime() + 3600_000),
      refreshExpiresAt: new Date(now.getTime() + 7_776_000_000),
    });

    const bad: FetchLike = async () => json({ error: `invalid_request ${APP.clientSecret} the-code` }, 400);
    const err = await exchangeShopifyCode(SHOP, "the-code", APP, bad, now).catch((e) => e);
    expect(err).toBeInstanceOf(ConnectorError);
    expect(err.authFailed).toBe(true);
    expect(err.message).not.toContain(APP.clientSecret);
    expect(err.message).not.toContain("the-code");
  });

  it("refresh sends grant_type=refresh_token", async () => {
    let body = new URLSearchParams();
    const f: FetchLike = async (_u, init) => {
      body = new URLSearchParams(init?.body);
      return json(granted);
    };
    await refreshShopifyTokens(SHOP, "shprt_old", APP, f, now);
    expect(Object.fromEntries(body)).toEqual({
      client_id: APP.clientId,
      client_secret: APP.clientSecret,
      grant_type: "refresh_token",
      refresh_token: "shprt_old",
    });
  });

  it("a 401 on refresh is authFailed, a 502 is transient, a network error is transient", async () => {
    const e401 = await refreshShopifyTokens(SHOP, "r", APP, async () => json({}, 401), now).catch((e) => e);
    expect(e401).toMatchObject({ authFailed: true, transient: false });
    const e502 = await refreshShopifyTokens(SHOP, "r", APP, async () => json({}, 502), now).catch((e) => e);
    expect(e502).toMatchObject({ authFailed: false, transient: true });
    const e429 = await refreshShopifyTokens(SHOP, "r", APP, async () => json({}, 429), now).catch((e) => e);
    expect(e429.transient).toBe(true);
    const net = await refreshShopifyTokens(SHOP, "r", APP, async () => Promise.reject(new Error("ECONNRESET")), now).catch((e) => e);
    expect(net).toMatchObject({ transient: true });
  });

  it("a response without a refresh token or expiry is authFailed", async () => {
    for (const body of [
      { access_token: "a", scope: "write_products", expires_in: 3600 },
      { access_token: "a", scope: "write_products", refresh_token: "r" },
    ]) {
      const err = await exchangeShopifyCode(SHOP, "c", APP, async () => json(body), now).catch((e) => e);
      expect(err).toMatchObject({ authFailed: true, message: "Shopify didn't give HUI a refreshable token." });
    }
  });

  it("refuses a shop that is not a myshopify domain before any request", async () => {
    const f = vi.fn();
    await expect(exchangeShopifyCode("evil.com", "c", APP, f as unknown as FetchLike, now)).rejects.toBeInstanceOf(ConnectorError);
    expect(f).not.toHaveBeenCalled();
  });
});

describe("scopes", () => {
  it("parseScopes trims and drops empties", () => {
    expect(parseScopes("write_products, write_content,,")).toEqual(["write_products", "write_content"]);
    expect(parseScopes("")).toEqual([]);
  });

  it("missingScopes lists the required scopes not granted", () => {
    expect(missingScopes(["write_products", "write_content"])).toEqual(["write_files"]);
    expect(missingScopes(["write_products", "write_content", "write_files", "read_orders"])).toEqual([]);
    expect(missingScopes([])).toEqual(["write_products", "write_content", "write_files"]);
  });
});

describe("replay window", () => {
  const now = new Date("2026-12-15T10:00:00Z");
  const sec = Math.floor(now.getTime() / 1000);
  it("accepts a fresh timestamp and rejects stale, future, missing and garbage", () => {
    expect(isFreshShopifyTimestamp(String(sec - 10), now)).toBe(true);
    expect(isFreshShopifyTimestamp(String(sec + 10), now)).toBe(true);
    expect(isFreshShopifyTimestamp(String(sec - 300), now)).toBe(true);
    expect(isFreshShopifyTimestamp(String(sec + 300), now)).toBe(true);
    expect(isFreshShopifyTimestamp(String(sec - 301), now)).toBe(false);
    expect(isFreshShopifyTimestamp(String(sec + 301), now)).toBe(false);
    expect(isFreshShopifyTimestamp(null, now)).toBe(false);
    expect(isFreshShopifyTimestamp("", now)).toBe(false);
    for (const g of ["abc", "1.5", "-5", "1e9", String(sec) + "x"]) expect(isFreshShopifyTimestamp(g, now)).toBe(false);
  });
});

describe("normalizeShop", () => {
  it("lowercases and trims a valid shop, null otherwise", () => {
    expect(normalizeShop("A1.myshopify.com")).toBe("a1.myshopify.com");
    expect(normalizeShop(" Hui-Dev.MyShopify.com ")).toBe("hui-dev.myshopify.com");
    expect(normalizeShop("a.myshopify.com.evil.com")).toBeNull();
    expect(normalizeShop(null)).toBeNull();
  });
});

describe("token response details", () => {
  const now = new Date("2026-12-15T10:00:00Z");
  it("keeps Shopify's raw scope string next to the parsed list", async () => {
    const t = await exchangeShopifyCode(SHOP, "c", APP, async () =>
      json({ access_token: "a", refresh_token: "r", expires_in: 3600, scope: "write_products, write_content" }), now);
    expect(t.scope).toBe("write_products, write_content");
    expect(t.scopes).toEqual(["write_products", "write_content"]);
  });
  it("a 200 whose JSON is null, a list or a string is a ConnectorError, not a TypeError", async () => {
    for (const body of [null, [], "ok"]) {
      const err = await exchangeShopifyCode(SHOP, "c", APP, async () => json(body), now).catch((e) => e);
      expect(err).toBeInstanceOf(ConnectorError);
      expect(err).toMatchObject({ message: "Shopify didn't give HUI a refreshable token." });
    }
  });
  it("a 200 that is not JSON is transient, not authFailed", async () => {
    const err = await exchangeShopifyCode(SHOP, "c", APP, async () => new Response("<html>", { status: 200 }), now).catch((e) => e);
    expect(err).toMatchObject({ transient: true, authFailed: false });
  });
});
