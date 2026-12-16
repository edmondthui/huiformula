import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notConnectedItemMessage, SHOPIFY_RECONNECT_MESSAGE } from "@/lib/connectors/platform-copy";
import { shopifyClient } from "@/lib/connectors/shopify-client";
import {
  getShopifyAccessToken,
  keepShopifyTokensFresh,
  KEEPALIVE_WINDOW_MS,
  markInstallationError,
  REFRESH_MARGIN_MS,
} from "@/lib/connectors/shopify-tokens";
import { ConnectorError } from "@/lib/connectors/types";
import { decryptSecret, encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, sites } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";
import { fakeShopify, type FakeShopify } from "../../helpers/fake-shopify";

const SHOP = "hui-dev-test.myshopify.com";
const NOW = new Date("2026-12-15T12:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let db: Db;
let shop: FakeShopify;
let siteId: string;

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
    tokenExpiresAt: new Date(NOW.getTime() + 30 * MINUTE),
    refreshExpiresAt: new Date(NOW.getTime() + 80 * DAY),
    ...over,
  });
}

const installation = async (s = SHOP) =>
  (await db.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, s)))[0];
const connection = async () => (await db.select().from(connections).where(eq(connections.siteId, siteId)))[0];
const storedAccess = async (s = SHOP) => decryptSecret((await installation(s)).accessEnc, SECRET_CONTEXT.shopifyAccessToken(s));
const storedRefresh = async (s = SHOP) =>
  decryptSecret((await installation(s)).refreshEnc ?? "", SECRET_CONTEXT.shopifyRefreshToken(s));

beforeEach(async () => {
  vi.unstubAllEnvs();
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  db = await createTestDb();
  shop = fakeShopify();
  vi.stubEnv("SHOPIFY_CLIENT_ID", shop.store.clientId);
  vi.stubEnv("SHOPIFY_CLIENT_SECRET", shop.store.clientSecret);
  const [site] = await db
    .insert(sites)
    .values({ accountId: "acc1", url: "https://hui-dev-test.example/", domain: "hui-dev-test.example" })
    .returning();
  siteId = site.id;
});

afterEach(() => {
  vi.restoreAllMocks();
});

const link = () =>
  db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] });

describe("getShopifyAccessToken", () => {
  it("returns the stored token while it has more than five minutes left", async () => {
    expect(REFRESH_MARGIN_MS).toBe(5 * 60_000);
    await install(shop, { tokenExpiresAt: new Date(NOW.getTime() + REFRESH_MARGIN_MS + 1000) });
    await expect(getShopifyAccessToken(db, SHOP, { fetch: shop.fetch, now: NOW })).resolves.toBe("shpat_fake_access_0");
    expect(shop.calls).toHaveLength(0);
  });

  it("refreshes and stores the rotated pair when it is about to expire", async () => {
    await install(shop, { tokenExpiresAt: new Date(NOW.getTime() + REFRESH_MARGIN_MS - 1000), lastError: "old" });
    const token = await getShopifyAccessToken(db, SHOP, { fetch: shop.fetch, now: NOW });
    expect(token).toBe("shpat_fake_access_1");
    expect(shop.calls).toHaveLength(1);
    expect(shop.calls[0].url).toBe("https://hui-dev-test.myshopify.com/admin/oauth/access_token");
    expect(shop.calls[0].form).toEqual({
      client_id: shop.store.clientId,
      client_secret: shop.store.clientSecret,
      grant_type: "refresh_token",
      refresh_token: "shprt_fake_refresh_0",
    });
    const row = await installation();
    expect(await storedAccess()).toBe("shpat_fake_access_1");
    expect(await storedRefresh()).toBe("shprt_fake_refresh_1");
    expect(row.accessEnc).not.toContain("shpat_fake_access_1");
    expect(row.tokenExpiresAt).toEqual(new Date(NOW.getTime() + 3600_000));
    expect(row.refreshExpiresAt).toEqual(new Date(NOW.getTime() + 90 * DAY));
    expect(row.status).toBe("active");
    expect(row.lastError).toBeNull();
    // The rotated pair works for the next caller without another request.
    await expect(getShopifyAccessToken(db, SHOP, { fetch: shop.fetch, now: NOW })).resolves.toBe("shpat_fake_access_1");
    expect(shop.calls).toHaveLength(1);
  });

  it("refreshes a token with no recorded expiry", async () => {
    await install(shop, { tokenExpiresAt: null });
    await expect(getShopifyAccessToken(db, SHOP, { fetch: shop.fetch, now: NOW })).resolves.toBe("shpat_fake_access_1");
  });

  it("two concurrent callers refresh once", async () => {
    await install(shop, { tokenExpiresAt: new Date(NOW.getTime() + MINUTE) });
    const tokens = await Promise.all([
      getShopifyAccessToken(db, SHOP, { fetch: shop.fetch, now: NOW }),
      getShopifyAccessToken(db, SHOP, { fetch: shop.fetch, now: NOW }),
    ]);
    expect(tokens).toEqual(["shpat_fake_access_1", "shpat_fake_access_1"]);
    expect(shop.tokenCalls()).toHaveLength(1);
    expect(await storedRefresh()).toBe("shprt_fake_refresh_1");
  });

  it("two concurrent 401s refresh once", async () => {
    // Shopify stopped accepting the stored token before its recorded expiry.
    await install(shop);
    const rejected = shop.store.accessToken;
    shop.expireAccessToken();
    const tokens = await Promise.all([
      getShopifyAccessToken(db, SHOP, { rejected, fetch: shop.fetch, now: NOW }),
      getShopifyAccessToken(db, SHOP, { rejected, fetch: shop.fetch, now: NOW }),
    ]);
    expect(shop.tokenCalls()).toHaveLength(1);
    expect(tokens).toEqual([shop.store.accessToken, shop.store.accessToken]);
    expect(await storedAccess()).toBe(shop.store.accessToken);
    expect(await storedRefresh()).toBe(shop.store.refreshToken);
  });

  it("two clients hitting 401 at once refresh once and both succeed", async () => {
    await install(shop);
    shop.on("ShopName", () => ({ shop: { name: "HUI dev test" } }));
    shop.expireAccessToken();
    const client = () =>
      shopifyClient({
        shopDomain: SHOP,
        getToken: (o) => getShopifyAccessToken(db, SHOP, { ...o, fetch: shop.fetch, now: NOW }),
        fetch: shop.fetch,
        sleep: async () => undefined,
      });
    const results = await Promise.all([client().query("query ShopName { shop { name } }"), client().query("query ShopName { shop { name } }")]);
    expect(results).toEqual([{ shop: { name: "HUI dev test" } }, { shop: { name: "HUI dev test" } }]);
    expect(shop.tokenCalls()).toHaveLength(1);
  });

  it("a rejected token that is no longer the stored one is not refreshed again", async () => {
    await install(shop);
    await expect(
      getShopifyAccessToken(db, SHOP, { rejected: "shpat_an_older_token", fetch: shop.fetch, now: NOW }),
    ).resolves.toBe("shpat_fake_access_0");
    expect(shop.calls).toHaveLength(0);
  });

  it("a rejected refresh marks the installation and its connection broken and is not retried", async () => {
    await install(shop, { tokenExpiresAt: new Date(NOW.getTime() + MINUTE) });
    await link();
    shop.store.rejectTokenRequests = true;
    const err = await getShopifyAccessToken(db, SHOP, { fetch: shop.fetch, now: NOW }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorError);
    expect((err as ConnectorError).authFailed).toBe(true);
    expect((err as ConnectorError).message).not.toContain("shp");
    expect(shop.calls).toHaveLength(1);

    const row = await installation();
    const conn = await connection();
    expect(row.status).toBe("error");
    expect(conn.status).toBe("error");
    for (const lastError of [row.lastError, conn.lastError]) {
      expect(lastError).toBe(SHOPIFY_RECONNECT_MESSAGE);
      expect(lastError).not.toContain("shpat_fake_access_0");
      expect(lastError).not.toContain("shprt_fake_refresh_0");
    }

    const again = await getShopifyAccessToken(db, SHOP, { fetch: shop.fetch, now: NOW }).catch((e: unknown) => e);
    expect(again).toBeInstanceOf(ConnectorError);
    expect((again as ConnectorError).transient).toBe(false);
    expect(shop.calls).toHaveLength(1);
  });

  it("a refresh token past its own expiry is not sent", async () => {
    await install(shop, { tokenExpiresAt: new Date(NOW.getTime() - DAY), refreshExpiresAt: new Date(NOW.getTime() - MINUTE) });
    const err = await getShopifyAccessToken(db, SHOP, { fetch: shop.fetch, now: NOW }).catch((e: unknown) => e);
    expect((err as ConnectorError).authFailed).toBe(true);
    expect(shop.calls).toHaveLength(0);
    expect((await installation()).status).toBe("error");
  });

  it("a 502 on refresh leaves the row untouched", async () => {
    await install(shop, { tokenExpiresAt: new Date(NOW.getTime() + MINUTE) });
    await link();
    const before = await installation();
    shop.store.oauthStatuses.push(502);
    const err = await getShopifyAccessToken(db, SHOP, { fetch: shop.fetch, now: NOW }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorError);
    expect((err as ConnectorError).transient).toBe(true);
    expect((err as ConnectorError).authFailed).toBe(false);
    expect(await installation()).toEqual(before);
    expect((await connection()).status).toBe("active");
    // The next attempt works: nothing was thrown away.
    await expect(getShopifyAccessToken(db, SHOP, { fetch: shop.fetch, now: NOW })).resolves.toBe("shpat_fake_access_1");
  });

  it("an uninstalled store gives the not-connected error without a request", async () => {
    await install(shop, { status: "uninstalled", accessEnc: "", refreshEnc: null, uninstalledAt: NOW });
    for (const s of [SHOP, "never-installed.myshopify.com"]) {
      const err = await getShopifyAccessToken(db, s, { fetch: shop.fetch, now: NOW }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConnectorError);
      expect((err as ConnectorError).message).toBe(notConnectedItemMessage("shopify"));
      expect((err as ConnectorError).transient).toBe(false);
      expect((err as ConnectorError).authFailed).toBe(false);
    }
    expect(shop.calls).toHaveLength(0);
    expect((await installation()).status).toBe("uninstalled");
  });

  it("refuses a shop that is not a myshopify domain", async () => {
    const err = await getShopifyAccessToken(db, "hui-dev-test.myshopify.com.attacker.com", { fetch: shop.fetch, now: NOW }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ConnectorError);
    expect(shop.calls).toHaveLength(0);
  });

  it("without the app's credentials nothing is sent and the row is untouched", async () => {
    await install(shop, { tokenExpiresAt: new Date(NOW.getTime() + MINUTE) });
    vi.stubEnv("SHOPIFY_CLIENT_SECRET", "");
    const err = await getShopifyAccessToken(db, SHOP, { fetch: shop.fetch, now: NOW }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorError);
    expect((err as ConnectorError).authFailed).toBe(false);
    expect(shop.calls).toHaveLength(0);
    expect((await installation()).status).toBe("active");
  });
});

describe("a HUI key problem is not the store's fault", () => {
  const breakKey = () => vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));

  it("a token HUI can't decrypt is transient and the store is not marked", async () => {
    for (const tokenExpiresAt of [new Date(NOW.getTime() + 30 * MINUTE), new Date(NOW.getTime() + MINUTE)]) {
      await db.delete(connections);
      await db.delete(shopifyInstallations);
      await install(shop, { tokenExpiresAt });
      await link();
      const before = await installation();
      breakKey();
      for (const opts of [{}, { rejected: "shpat_fake_access_0" }]) {
        const err = await getShopifyAccessToken(db, SHOP, { ...opts, fetch: shop.fetch, now: NOW }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ConnectorError);
        expect((err as ConnectorError).transient).toBe(true);
        expect((err as ConnectorError).authFailed).toBe(false);
      }
      expect(shop.calls).toHaveLength(0);
      expect(await installation()).toEqual(before);
      expect((await connection()).status).toBe("active");
    }
  });

  it("a token HUI can't decrypt is logged by error name and shop, nothing secret", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await install(shop, { tokenExpiresAt: new Date(NOW.getTime() + 30 * MINUTE) });
    await link();
    const enc = (await installation()).accessEnc;
    breakKey();
    await getShopifyAccessToken(db, SHOP, { fetch: shop.fetch, now: NOW }).catch(() => undefined);
    const lines = error.mock.calls.map((c) => c.map(String).join(" "));
    expect(lines.some((l) => l.includes(SHOP) && /token decrypt failed/.test(l))).toBe(true);
    for (const l of lines) {
      expect(l).not.toContain(enc);
      expect(l).not.toContain("shpat_");
      expect(l).not.toContain("shprt_");
    }
    error.mockRestore();
  });

  it("keepalive with a broken key marks nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await install(shop, { refreshExpiresAt: new Date(NOW.getTime() + DAY) });
    await link();
    breakKey();
    await expect(keepShopifyTokensFresh(db, NOW, shop.fetch)).resolves.toEqual({ refreshed: 0, failed: 1 });
    expect(shop.calls).toHaveLength(0);
    expect((await installation()).status).toBe("active");
    expect((await installation()).lastError).toBeNull();
    expect((await connection()).status).toBe("active");
  });

  it("a row with no refresh token at all is still the store's to reconnect", async () => {
    await install(shop, { tokenExpiresAt: null, refreshEnc: null });
    const err = await getShopifyAccessToken(db, SHOP, { fetch: shop.fetch, now: NOW }).catch((e: unknown) => e);
    expect((err as ConnectorError).authFailed).toBe(true);
    expect(shop.calls).toHaveLength(0);
    expect((await installation()).status).toBe("error");
  });
});

describe("a fresh token", () => {
  it("is read without a transaction, a lock or a request", async () => {
    await install(shop);
    const transaction = vi.spyOn(db, "transaction");
    await expect(getShopifyAccessToken(db, SHOP, { fetch: shop.fetch, now: NOW })).resolves.toBe("shpat_fake_access_0");
    expect(transaction).not.toHaveBeenCalled();
    expect(shop.calls).toHaveLength(0);
    // Near expiry, or after a 401, it goes through the locked path.
    await getShopifyAccessToken(db, SHOP, { rejected: "shpat_an_older_token", fetch: shop.fetch, now: NOW });
    expect(transaction).toHaveBeenCalledTimes(1);
    await getShopifyAccessToken(db, SHOP, { fetch: shop.fetch, now: new Date(NOW.getTime() + 26 * MINUTE) });
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(shop.tokenCalls()).toHaveLength(1);
  });
});

describe("markInstallationError", () => {
  it("scrubs both tokens from the stored message", async () => {
    await install(shop);
    await link();
    await markInstallationError(db, SHOP, "Shopify said shpat_fake_access_0 and shprt_fake_refresh_0 are no good");
    for (const lastError of [(await installation()).lastError, (await connection()).lastError]) {
      expect(lastError).toBe("Shopify said [redacted] and [redacted] are no good");
    }
    expect((await installation()).status).toBe("error");
    expect((await connection()).status).toBe("error");
  });

  it("works for a store that is not linked to a site, and leaves an uninstalled one alone", async () => {
    await install(shop);
    await markInstallationError(db, SHOP, SHOPIFY_RECONNECT_MESSAGE);
    expect((await installation()).status).toBe("error");

    const other = fakeShopify({ shop: "gone-store.myshopify.com" });
    await install(other, { status: "uninstalled", accessEnc: "", refreshEnc: null });
    await markInstallationError(db, "gone-store.myshopify.com", SHOPIFY_RECONNECT_MESSAGE);
    const row = await installation("gone-store.myshopify.com");
    expect(row.status).toBe("uninstalled");
    expect(row.lastError).toBeNull();
  });
});

describe("keepShopifyTokensFresh", () => {
  it("keepalive refreshes only installations within 30 days of refresh expiry, linked or not", async () => {
    expect(KEEPALIVE_WINDOW_MS).toBe(30 * DAY);
    // Each store answers on its own host; one fetch routes to the right one.
    const stores = new Map<string, FakeShopify>();
    const add = async (name: string, over: Partial<typeof shopifyInstallations.$inferInsert>) => {
      const fake = name === SHOP ? shop : fakeShopify({ shop: name });
      stores.set(name, fake);
      await install(fake, over);
      return fake;
    };
    const linked = await add(SHOP, { refreshExpiresAt: new Date(NOW.getTime() + 29 * DAY) });
    await link();
    const unlinked = await add("unlinked-store.myshopify.com", { refreshExpiresAt: new Date(NOW.getTime() + 10 * DAY) });
    const fresh = await add("fresh-store.myshopify.com", { refreshExpiresAt: new Date(NOW.getTime() + 31 * DAY) });
    const broken = await add("broken-store.myshopify.com", { status: "error", refreshExpiresAt: new Date(NOW.getTime() + DAY) });
    const removed = await add("removed-store.myshopify.com", {
      status: "uninstalled",
      accessEnc: "",
      refreshEnc: null,
      refreshExpiresAt: new Date(NOW.getTime() + DAY),
    });
    const fetch: FakeShopify["fetch"] = (url, init) => stores.get(new URL(url).host)!.fetch(url, init);

    await expect(keepShopifyTokensFresh(db, NOW, fetch)).resolves.toEqual({ refreshed: 2, failed: 0 });
    expect(linked.tokenCalls()).toHaveLength(1);
    expect(unlinked.tokenCalls()).toHaveLength(1);
    for (const untouched of [fresh, broken, removed]) expect(untouched.calls).toHaveLength(0);
    expect(await storedRefresh(SHOP)).toBe(linked.store.refreshToken);
    expect(await storedRefresh("unlinked-store.myshopify.com")).toBe(unlinked.store.refreshToken);
    expect((await installation(SHOP)).refreshExpiresAt).toEqual(new Date(NOW.getTime() + 90 * DAY));

    // Refreshed stores are outside the window now: a second sweep sends nothing.
    await expect(keepShopifyTokensFresh(db, NOW, fetch)).resolves.toEqual({ refreshed: 0, failed: 0 });
    expect(linked.tokenCalls()).toHaveLength(1);
  });

  it("a store that stops being active after the list was read is skipped, not counted as failed", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const other = fakeShopify({ shop: "second-store.myshopify.com" });
    await install(shop, { refreshExpiresAt: new Date(NOW.getTime() + DAY) });
    await install(other, { refreshExpiresAt: new Date(NOW.getTime() + 2 * DAY) });
    const fetch: FakeShopify["fetch"] = (url, init) => (new URL(url).host === SHOP ? shop : other).fetch(url, init);
    // After the first store's refresh, the store not yet refreshed is uninstalled before its turn.
    let calls = 0;
    const racing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "transaction") return Reflect.get(target, prop, receiver);
        return async (...args: Parameters<Db["transaction"]>) => {
          const out = await target.transaction(...args);
          if (++calls === 1) {
            const gone = shop.tokenCalls().length === 0 ? SHOP : "second-store.myshopify.com";
            await target.update(shopifyInstallations).set({ status: "uninstalled" }).where(eq(shopifyInstallations.shopDomain, gone));
          }
          return out;
        };
      },
    });

    await expect(keepShopifyTokensFresh(racing, NOW, fetch)).resolves.toEqual({ refreshed: 1, failed: 0 });
    expect(log).not.toHaveBeenCalled();
  });

  it("counts failures, carries on, and logs the error name only", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const other = fakeShopify({ shop: "second-store.myshopify.com" });
    await install(shop, { refreshExpiresAt: new Date(NOW.getTime() + DAY) });
    await install(other, { refreshExpiresAt: new Date(NOW.getTime() + 2 * DAY) });
    shop.store.rejectTokenRequests = true;
    const fetch: FakeShopify["fetch"] = (url, init) => (new URL(url).host === SHOP ? shop : other).fetch(url, init);

    await expect(keepShopifyTokensFresh(db, NOW, fetch)).resolves.toEqual({ refreshed: 1, failed: 1 });
    expect((await installation(SHOP)).status).toBe("error");
    expect((await installation("second-store.myshopify.com")).status).toBe("active");
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toContain("ConnectorError");
    expect(logged).toContain(SHOP);
    expect(logged).not.toContain("shpat_");
    expect(logged).not.toContain("shprt_");
    expect(logged).not.toContain(shop.store.clientSecret);
  });
});
