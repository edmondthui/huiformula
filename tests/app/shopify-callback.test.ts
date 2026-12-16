import { createHmac, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import {
  openStorePass,
  sealShopifyState,
  SHOPIFY_PASS_COOKIE,
  SHOPIFY_STATE_COOKIE,
} from "@/lib/connectors/shopify-oauth";
import { decryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { shopifyInstallations } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";
import { fakeShopify, type FakeShopify } from "../helpers/fake-shopify";

const state = vi.hoisted(() => ({
  db: null as unknown,
  fetch: null as unknown,
  session: vi.fn(async () => null),
  saveThrows: false,
}));
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: state.session }));
vi.mock("@/lib/crawl/safe-fetch", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/crawl/safe-fetch")>();
  return { ...orig, safeFetch: ((url, init) => (state.fetch as FetchLike)(url, init)) as FetchLike };
});

vi.mock("@/lib/connectors/shopify-installation", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/connectors/shopify-installation")>();
  return {
    ...orig,
    saveInstallation: (...args: Parameters<typeof orig.saveInstallation>) =>
      state.saveThrows ? Promise.reject(new TypeError("database down")) : orig.saveInstallation(...args),
  };
});

import { GET } from "@/app/api/shopify/callback/route";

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
  state.saveThrows = false;
  vi.stubEnv("SHOPIFY_CLIENT_ID", shop.store.clientId);
  vi.stubEnv("SHOPIFY_CLIENT_SECRET", shop.store.clientSecret);
});

function signed(params: Record<string, string>, secret = shop.store.clientSecret): URLSearchParams {
  const q = new URLSearchParams(params);
  const message = [...q.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  q.set("hmac", createHmac("sha256", secret).update(message).digest("hex"));
  return q;
}

/** Shopify's redirect back after the merchant approved: a fresh code, the state nonce, signed. */
function callback(opts: { stateShop?: string; nonce?: string; cookie?: string | null; secret?: string; params?: Record<string, string> } = {}) {
  const sealed = sealShopifyState(opts.stateShop ?? SHOP);
  const code = shop.issueCode();
  const q = signed(
    { code, shop: SHOP, state: opts.nonce ?? sealed.nonce, timestamp: String(Math.floor(Date.now() / 1000)), host: "aG9zdA", ...opts.params },
    opts.secret,
  );
  const cookie = opts.cookie === undefined ? sealed.cookie : opts.cookie;
  const headers: Record<string, string> = cookie === null ? {} : { cookie: `${SHOPIFY_STATE_COOKIE}=${cookie}` };
  return { code, hmac: q.get("hmac")!, res: GET(new Request(`https://huiformula.com/api/shopify/callback?${q}`, { headers })) };
}

const cookieOf = (res: Response, name: string): { value: string; raw: string } | null => {
  const raw = res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  return raw ? { value: decodeURIComponent(raw.slice(name.length + 1).split(";")[0]), raw } : null;
};
const expectStateCleared = (res: Response) => {
  const c = cookieOf(res, SHOPIFY_STATE_COOKIE)!;
  expect(c.value).toBe("");
  expect(c.raw).toMatch(/Max-Age=0/);
  expect(c.raw).toMatch(/Path=\/api\/shopify/);
};
const installations = () => db.select().from(shopifyInstallations);

describe("GET /api/shopify/callback", () => {
  it("stores the installation and redirects to the link page with a store pass, signed out", async () => {
    const { res: pending } = callback();
    const res = await pending;
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://huiformula.com/shopify/link");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(state.session).not.toHaveBeenCalled();

    const [row] = await installations();
    expect(row).toMatchObject({ shopDomain: SHOP, status: "active", appId: shop.store.clientId, scopes: shop.store.scope, shopName: "HUI Dev Test" });
    expect(decryptSecret(row.accessEnc, SECRET_CONTEXT.shopifyAccessToken(SHOP))).toBe(shop.store.accessToken);
    // The code exchange asked for an expiring token.
    expect(shop.tokenCalls()[0].form).toMatchObject({ client_id: shop.store.clientId, expiring: "1" });

    const pass = cookieOf(res, SHOPIFY_PASS_COOKIE)!;
    expect(pass.raw).toMatch(/HttpOnly/i);
    expect(pass.raw).toMatch(/Path=\/;/);
    expect(openStorePass(pass.value)).toEqual(expect.objectContaining({ shop: SHOP, installedAt: row.installedAt.getTime() }));
    expectStateCleared(res);
  });

  it("callback with a bad hmac makes no token request", async () => {
    const res = await callback({ secret: "not-the-secret" }).res;
    expect(res.headers.get("location")).toBe("https://huiformula.com/shopify/link?problem=failed");
    expect(shop.calls).toHaveLength(0);
    expect(await installations()).toHaveLength(0);
    expect(cookieOf(res, SHOPIFY_PASS_COOKIE)).toBeNull();
  });

  it("an old signed callback (a replay) makes no token request", async () => {
    const res = await callback({ params: { timestamp: String(Math.floor(Date.now() / 1000) - 3600) } }).res;
    expect(res.headers.get("location")).toBe("https://huiformula.com/shopify/link?problem=failed");
    expect(shop.calls).toHaveLength(0);
  });

  it("a state nonce that doesn't match makes no token request", async () => {
    for (const opts of [{ nonce: "guess" }, { cookie: null }, { cookie: "garbage" }]) {
      const res = await callback(opts).res;
      expect(res.headers.get("location")).toBe("https://huiformula.com/shopify/link?problem=expired");
      expect(cookieOf(res, SHOPIFY_PASS_COOKIE)).toBeNull();
    }
    expect(shop.calls).toHaveLength(0);
    expect(await installations()).toHaveLength(0);
  });

  it("a shop different from the one in the state is refused", async () => {
    const res = await callback({ stateShop: "another-store.myshopify.com" }).res;
    expect(res.headers.get("location")).toBe("https://huiformula.com/shopify/link?problem=failed");
    expect(shop.calls).toHaveLength(0);
    const bad = await callback({ params: { shop: "hui-dev-test.myshopify.com.attacker.com" } }).res;
    expect(bad.headers.get("location")).toBe("https://huiformula.com/shopify/link?problem=failed");
    expect(shop.calls).toHaveLength(0);
    expect(await installations()).toHaveLength(0);
  });

  it("a grant missing a scope stores nothing", async () => {
    shop.store.scope = "write_products,write_content";
    const res = await callback().res;
    expect(res.headers.get("location")).toBe("https://huiformula.com/shopify/link?problem=failed");
    expect(await installations()).toHaveLength(0);
    expect(cookieOf(res, SHOPIFY_PASS_COOKIE)).toBeNull();
  });

  it("a refused code exchange stores nothing and logs no secret", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    shop.store.oauthStatuses = [400];
    const { res: pending, code, hmac } = callback();
    const res = await pending;
    expect(res.headers.get("location")).toBe("https://huiformula.com/shopify/link?problem=failed");
    expect(await installations()).toHaveLength(0);
    for (const args of error.mock.calls) {
      const line = args.map(String).join(" ");
      for (const secret of [code, hmac, shop.store.clientSecret, shop.store.accessToken]) expect(line).not.toContain(secret);
    }
    error.mockRestore();
  });

  it("a thrown saveInstallation is a failed install, not a raw 500, and logs name and shop only", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    state.saveThrows = true;
    const { code, hmac, res } = callback();
    const r = await res;
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe("https://huiformula.com/shopify/link?problem=failed");
    expectStateCleared(r);
    expect(cookieOf(r, SHOPIFY_PASS_COOKIE)).toBeNull();
    const lines = error.mock.calls.map((c) => c.map(String).join(" "));
    expect(lines.some((l) => l.includes("TypeError") && l.includes(SHOP))).toBe(true);
    for (const l of lines) {
      expect(l).not.toContain(code);
      expect(l).not.toContain(hmac);
      expect(l).not.toContain("shpat_");
    }
    error.mockRestore();
  });

  it("an unsigned request (no parameters, or a bad signature) leaves the state cookie alone", async () => {
    // A link anyone could open must not cut short a merchant's install in progress.
    const sealed = sealShopifyState(SHOP);
    const bare = await GET(new Request("https://huiformula.com/api/shopify/callback", { headers: { cookie: `${SHOPIFY_STATE_COOKIE}=${sealed.cookie}` } }));
    expect(bare.headers.get("location")).toBe("https://huiformula.com/shopify/link?problem=failed");
    expect(cookieOf(bare, SHOPIFY_STATE_COOKIE)).toBeNull();
    expect(cookieOf((await callback({ secret: "not-the-secret" }).res), SHOPIFY_STATE_COOKIE)).toBeNull();
    expect(shop.calls).toHaveLength(0);
  });

  it("the state cookie is cleared on every outcome of a signed request", async () => {
    const outcomes = [
      callback(),
      callback({ nonce: "guess" }),
      callback({ cookie: null }),
      callback({ stateShop: "another-store.myshopify.com" }),
      callback({ params: { code: "" } }),
    ];
    for (const { res } of outcomes) expectStateCleared(await res);
  });

  it("no code or hmac survives in the redirect URL", async () => {
    for (const opts of [{}, { secret: "nope" }, { nonce: "guess" }, { stateShop: "another-store.myshopify.com" }]) {
      const { res: pending, code, hmac } = callback(opts);
      const location = (await pending).headers.get("location")!;
      expect(location).not.toContain(code);
      expect(location).not.toContain(hmac);
      expect(location).not.toContain("code=");
      expect(location).not.toContain("hmac");
      expect(location).not.toContain("shpat_");
    }
  });
});
