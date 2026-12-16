import { describe, expect, it, vi } from "vitest";
import {
  SHOPIFY_API_VERSION,
  SHOPIFY_FORBIDDEN_MESSAGE,
  SHOPIFY_UNAVAILABLE_MESSAGE,
  ShopifyError,
  shopifyClient,
  userErrorMessage,
} from "@/lib/connectors/shopify-client";
import { ConnectorError } from "@/lib/connectors/types";
import { fakeShopify, type FakeShopify } from "../../helpers/fake-shopify";

const SHOP = "hui-dev-test.myshopify.com";
const SHOP_QUERY = "query ShopName { shop { name } }";

function setup(over: { getToken?: (o?: { rejected?: string }) => Promise<string> } = {}) {
  const shop = fakeShopify();
  shop.on("ShopName", () => ({ shop: { name: "HUI dev test" } }));
  const sleep = vi.fn<(ms: number) => Promise<void>>(async () => undefined);
  const getToken = vi.fn(over.getToken ?? (async () => shop.store.accessToken));
  const client = shopifyClient({ shopDomain: SHOP, getToken, fetch: shop.fetch, sleep });
  return { shop, sleep, getToken, client };
}

async function thrown(p: Promise<unknown>): Promise<ShopifyError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ShopifyError);
    expect(err).toBeInstanceOf(ConnectorError);
    return err as ShopifyError;
  }
  throw new Error("expected the query to throw");
}

const throttled = (shop: FakeShopify, times: number) => {
  Object.assign(shop.store.throttle, { requestedQueryCost: 300, currentlyAvailable: 100, restoreRate: 100, throttledTimes: times });
};

describe("shopifyClient", () => {
  it("sends the token header to the versioned endpoint on the shop's own host", async () => {
    const { shop, client } = setup();
    const data = await client.query<{ shop: { name: string } }>(SHOP_QUERY, { first: 1 });
    expect(data).toEqual({ shop: { name: "HUI dev test" } });
    expect(SHOPIFY_API_VERSION).toBe("2026-10");
    expect(client.shopDomain).toBe(SHOP);
    expect(shop.calls).toHaveLength(1);
    const [call] = shop.calls;
    expect(call.url).toBe("https://hui-dev-test.myshopify.com/admin/api/2026-10/graphql.json");
    expect(call.method).toBe("POST");
    expect(call.token).toBe("shpat_fake_access_0");
    expect(call.document).toBe(SHOP_QUERY);
    expect(call.variables).toEqual({ first: 1 });
  });

  it("asks for manual redirects and a timeout on every request", async () => {
    const { shop } = setup();
    const inits: unknown[] = [];
    const client = shopifyClient({
      shopDomain: SHOP,
      getToken: async () => shop.store.accessToken,
      fetch: (url, init) => {
        inits.push(init);
        return shop.fetch(url, init);
      },
      sleep: async () => undefined,
    });
    await client.query(SHOP_QUERY);
    const init = inits[0] as { redirect?: string; signal?: AbortSignal };
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("refuses a shop that is not a myshopify domain before any request", () => {
    const { shop } = setup();
    for (const bad of ["hui-dev-test.myshopify.com.attacker.com", "example.com", "hui-dev-test.myshopify.com/x"]) {
      expect(() => shopifyClient({ shopDomain: bad, getToken: async () => "t", fetch: shop.fetch })).toThrow(ConnectorError);
    }
    expect(shop.calls).toHaveLength(0);
  });

  it("waits out THROTTLED by the restore rate, then succeeds", async () => {
    const { shop, sleep, client } = setup();
    throttled(shop, 1);
    await expect(client.query(SHOP_QUERY)).resolves.toEqual({ shop: { name: "HUI dev test" } });
    expect(sleep.mock.calls).toEqual([[2000]]);
    expect(shop.calls).toHaveLength(2);
  });

  it("keeps a throttle wait between 1 and 10 seconds", async () => {
    const { shop, sleep, client } = setup();
    Object.assign(shop.store.throttle, { requestedQueryCost: 5000, currentlyAvailable: 100, restoreRate: 50, throttledTimes: 1 });
    await client.query(SHOP_QUERY);
    Object.assign(shop.store.throttle, { requestedQueryCost: 100, currentlyAvailable: 500, restoreRate: 50, throttledTimes: 1 });
    await client.query(SHOP_QUERY);
    expect(sleep.mock.calls).toEqual([[10_000], [1000]]);
  });

  it("gives up after two throttled retries as transient", async () => {
    const { shop, sleep, client } = setup();
    throttled(shop, 5);
    const err = await thrown(client.query(SHOP_QUERY));
    expect(err.transient).toBe(true);
    expect(err.authFailed).toBe(false);
    expect(err.code).toBe("THROTTLED");
    expect(shop.calls).toHaveLength(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("waits before a request when the last reply left under 100 points", async () => {
    const { shop, sleep, client } = setup();
    Object.assign(shop.store.throttle, { currentlyAvailable: 40, restoreRate: 50 });
    await client.query(SHOP_QUERY);
    expect(sleep).not.toHaveBeenCalled();
    await client.query(SHOP_QUERY);
    // 60 points short at 50 a second: 2 seconds (whole seconds, at most 5).
    expect(sleep.mock.calls).toEqual([[2000]]);
    Object.assign(shop.store.throttle, { currentlyAvailable: 0, restoreRate: 1 });
    await client.query(SHOP_QUERY);
    await client.query(SHOP_QUERY);
    expect(sleep.mock.calls.at(-1)).toEqual([5000]);
  });

  it("does not wait when the last reply left 100 points or more", async () => {
    const { shop, sleep, client } = setup();
    Object.assign(shop.store.throttle, { currentlyAvailable: 100 });
    await client.query(SHOP_QUERY);
    await client.query(SHOP_QUERY);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("401 forces one token refresh and retries once", async () => {
    const shop = fakeShopify();
    shop.on("ShopName", () => ({ shop: { name: "HUI dev test" } }));
    const stale = shop.store.accessToken;
    shop.expireAccessToken();
    const getToken = vi.fn(async (o?: { rejected?: string }) => (o?.rejected ? shop.store.accessToken : stale));
    const client = shopifyClient({ shopDomain: SHOP, getToken, fetch: shop.fetch, sleep: async () => undefined });
    await expect(client.query(SHOP_QUERY)).resolves.toEqual({ shop: { name: "HUI dev test" } });
    expect(getToken.mock.calls).toEqual([[], [{ rejected: stale }]]);
    expect(shop.calls.map((c) => c.token)).toEqual([stale, shop.store.accessToken]);
  });

  it("a second 401 is authFailed and is not retried again", async () => {
    const { shop, getToken, client } = setup({ getToken: async () => "shpat_never_valid" });
    const err = await thrown(client.query(SHOP_QUERY));
    expect(err.authFailed).toBe(true);
    expect(err.transient).toBe(false);
    expect(err.status).toBe(401);
    expect(shop.calls).toHaveLength(2);
    expect(getToken).toHaveBeenCalledTimes(2);
  });

  it("403 is not authFailed and not transient", async () => {
    const { shop, getToken, client } = setup();
    shop.store.graphqlStatuses.push(403);
    const err = await thrown(client.query(SHOP_QUERY));
    expect(err.message).toBe(SHOPIFY_FORBIDDEN_MESSAGE);
    expect(err.status).toBe(403);
    expect(err.authFailed).toBe(false);
    expect(err.transient).toBe(false);
    expect(getToken).toHaveBeenCalledTimes(1);
  });

  it.each([402, 404, 423])("%i says the store isn't available, not transient", async (status) => {
    const { shop, client } = setup();
    shop.store.graphqlStatuses.push(status);
    const err = await thrown(client.query(SHOP_QUERY));
    expect(err.message).toBe(SHOPIFY_UNAVAILABLE_MESSAGE);
    expect(err.status).toBe(status);
    expect(err.transient).toBe(false);
    expect(err.authFailed).toBe(false);
  });

  it("502 is transient", async () => {
    const { shop, client } = setup();
    shop.store.graphqlStatuses.push(502);
    const err = await thrown(client.query(SHOP_QUERY));
    expect(err.transient).toBe(true);
    expect(err.authFailed).toBe(false);
    expect(shop.calls).toHaveLength(1);
  });

  it("429 and a network failure are transient", async () => {
    const { shop, client } = setup();
    shop.store.graphqlStatuses.push(429);
    expect((await thrown(client.query(SHOP_QUERY))).transient).toBe(true);
    shop.setIntercept(() => {
      throw new TypeError("fetch failed");
    });
    const err = await client.query(SHOP_QUERY).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorError);
    expect((err as ConnectorError).transient).toBe(true);
  });

  it("a 429 with a short Retry-After is waited out (bounded) and retried", async () => {
    const { shop, sleep, client } = setup();
    let sent = 0;
    shop.setIntercept(() => {
      sent += 1;
      return sent === 1 ? new Response("{}", { status: 429, headers: { "Retry-After": "2.0" } }) : undefined;
    });
    await expect(client.query(SHOP_QUERY)).resolves.toEqual({ shop: { name: "HUI dev test" } });
    expect(sleep.mock.calls).toEqual([[2000]]);
    expect(sent).toBe(2);
  });

  it("a 429 without Retry-After, with one too long, or repeated past the retry budget is transient", async () => {
    for (const header of [null, "60", "soon"]) {
      const { shop, sleep, client } = setup();
      shop.setIntercept(() => new Response("{}", { status: 429, headers: header === null ? {} : { "Retry-After": header } }));
      const err = await thrown(client.query(SHOP_QUERY));
      expect(err.transient).toBe(true);
      expect(err.status).toBe(429);
      expect(sleep).not.toHaveBeenCalled();
    }
    const { shop, sleep, client } = setup();
    shop.setIntercept(() => new Response("{}", { status: 429, headers: { "Retry-After": "1" } }));
    expect((await thrown(client.query(SHOP_QUERY))).transient).toBe(true);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("a redirect is refused", async () => {
    const { shop, client } = setup();
    shop.store.graphqlStatuses.push(302);
    const err = await thrown(client.query(SHOP_QUERY));
    expect(err.status).toBe(302);
    expect(err.transient).toBe(false);
    expect(err.authFailed).toBe(false);
    // Never followed: one request, to the shop's own host.
    expect(shop.calls).toHaveLength(1);
  });

  it("any other GraphQL error is fixed copy, not transient", async () => {
    const { shop, client } = setup();
    shop.setIntercept(() =>
      shop.json(200, { errors: [{ message: "Access denied for productUpdate field. shpat_fake_access_0", extensions: { code: "ACCESS_DENIED" } }] }),
    );
    const err = await thrown(client.query(SHOP_QUERY));
    expect(err.message).toBe("Shopify couldn't run HUI's request.");
    expect(err.code).toBe("ACCESS_DENIED");
    expect(err.transient).toBe(false);
    expect(err.authFailed).toBe(false);
  });

  it("INTERNAL_SERVER_ERROR with no data is transient, for a query and a mutation", async () => {
    for (const document of [SHOP_QUERY, "mutation Touch { touch { ok } }"]) {
      for (const body of [
        { data: null, errors: [{ message: "Internal error", extensions: { code: "INTERNAL_SERVER_ERROR" } }] },
        { errors: [{ message: "Internal error", extensions: { code: "INTERNAL_SERVER_ERROR" } }] },
      ]) {
        const { shop, client } = setup();
        shop.setIntercept(() => shop.json(200, body));
        const err = await thrown(client.query(document));
        expect(err.transient).toBe(true);
        expect(err.authFailed).toBe(false);
        expect(err.code).toBe("INTERNAL_SERVER_ERROR");
        expect(shop.calls).toHaveLength(1);
      }
    }
  });

  it("errors alongside data are still a failure, not transient", async () => {
    const { shop, client } = setup();
    shop.setIntercept(() =>
      shop.json(200, {
        data: { shop: { name: "HUI dev test" } },
        errors: [{ message: "Internal error", extensions: { code: "INTERNAL_SERVER_ERROR" } }],
      }),
    );
    const err = await thrown(client.query(SHOP_QUERY));
    expect(err.message).toBe("Shopify couldn't run HUI's request.");
    expect(err.transient).toBe(false);
    expect(err.code).toBe("INTERNAL_SERVER_ERROR");
  });

  it("cancels the body of a redirect it refuses", async () => {
    const { shop, client } = setup();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    shop.setIntercept(() => new Response(body, { status: 302, headers: { location: "https://elsewhere.example/" } }));
    expect((await thrown(client.query(SHOP_QUERY))).status).toBe(302);
    expect(cancelled).toBe(true);
  });

  it("a 200 that isn't JSON is transient", async () => {
    const { shop, client } = setup();
    shop.setIntercept(() => new Response("<html>maintenance</html>", { status: 200 }));
    expect((await thrown(client.query(SHOP_QUERY))).transient).toBe(true);
  });

  it("no token in any thrown message", async () => {
    const token = "shpat_fake_access_0";
    const cases: ((shop: FakeShopify) => void)[] = [
      (s) => s.store.graphqlStatuses.push(302),
      (s) => s.store.graphqlStatuses.push(401, 401),
      (s) => s.store.graphqlStatuses.push(402),
      (s) => s.store.graphqlStatuses.push(403),
      (s) => s.store.graphqlStatuses.push(418),
      (s) => s.store.graphqlStatuses.push(429),
      (s) => s.store.graphqlStatuses.push(502),
      (s) => throttled(s, 5),
      (s) => s.setIntercept(() => s.json(200, { errors: [{ message: `bad token ${token}` }] })),
      (s) => s.setIntercept(() => s.json(400, { errors: `echo ${token}` })),
      (s) => s.setIntercept(() => new Response(`not json ${token}`, { status: 200 })),
      (s) =>
        s.setIntercept((call) => {
          throw new Error(`connect failed with header ${call.token}`);
        }),
    ];
    for (const arrange of cases) {
      const { shop, client } = setup();
      arrange(shop);
      const err = (await client.query(SHOP_QUERY).catch((e: unknown) => e)) as ConnectorError;
      expect(err).toBeInstanceOf(ConnectorError);
      expect(err.message).not.toContain(token);
      expect(err.message).not.toContain("shpat_");
      expect(JSON.stringify(err)).not.toContain(token);
      expect(String(err.stack)).not.toContain(token);
    }
  });
});

describe("userErrorMessage", () => {
  it("is null when there are no user errors", () => {
    expect(userErrorMessage(undefined)).toBeNull();
    expect(userErrorMessage([])).toBeNull();
  });

  it("gives the first message, tags stripped, at most 200 characters", () => {
    expect(userErrorMessage([{ message: "Title <b>can't</b>   be blank" }, { message: "second" }])).toBe("Title can't be blank");
    const long = userErrorMessage([{ message: "x".repeat(500) }]);
    expect(long).toHaveLength(200);
  });

  it("still reports an error whose message can't be read", () => {
    expect(userErrorMessage([{ message: 42 }])).toBe("Shopify didn't accept this change.");
    expect(userErrorMessage([{}, { message: "Handle has already been taken" }])).toBe("Handle has already been taken");
  });
});
