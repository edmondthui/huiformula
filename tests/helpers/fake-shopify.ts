import type { FetchLike } from "@/lib/crawl/safe-fetch";

/**
 * An in-memory Shopify store behind a `FetchLike`: the OAuth token endpoint and the Admin
 * GraphQL endpoint. This file is the skeleton only. GraphQL operations are answered by
 * handlers registered by operation name (`on`); each task that adds a query or mutation
 * registers its own here.
 */

export const FAKE_SHOPIFY_API_VERSION = "2026-10";

export interface FakeShopifyCall {
  method: string;
  url: string;
  host: string;
  path: string;
  kind: "oauth" | "graphql" | "other";
  /** `X-Shopify-Access-Token` as sent. */
  token: string | null;
  /** The form of a token request. */
  form: Record<string, string> | null;
  /** Operation name, document and variables of a GraphQL request. */
  operation: string | null;
  document: string | null;
  variables: Record<string, unknown> | null;
}

export interface FakeUserError {
  field: string[] | null;
  message: string;
}

export interface FakeThrottle {
  maximumAvailable: number;
  currentlyAvailable: number;
  restoreRate: number;
  /** Reported as `requestedQueryCost` (and `actualQueryCost` on a reply that ran). */
  requestedQueryCost: number;
  /** How many of the next GraphQL requests are answered with a `THROTTLED` error. */
  throttledTimes: number;
}

export interface FakeStore {
  shop: string;
  clientId: string;
  clientSecret: string;
  /** The `scope` string the token endpoint returns. */
  scope: string;
  /** The only access token the store accepts; a refresh replaces it. */
  accessToken: string;
  /** The only refresh token the store accepts; a refresh replaces it (rotation). */
  refreshToken: string;
  /** Authorization codes not yet used; each works once. */
  codes: Set<string>;
  accessTtlSeconds: number;
  refreshTtlSeconds: number;
  /** True: every token request is refused with 400, as for a revoked or expired refresh token. */
  rejectTokenRequests: boolean;
  /** HTTP statuses for the next token requests, one each (for example `[502]`). */
  oauthStatuses: number[];
  /** HTTP statuses for the next GraphQL requests, one each, checked before the token. */
  graphqlStatuses: number[];
  throttle: FakeThrottle;
  /** `userErrors` a handler should return, by operation name. */
  userErrors: Record<string, FakeUserError[]>;
  /** Free space for the objects later tasks keep (products, pages, articles, …). */
  data: Record<string, unknown>;
}

export interface FakeShopifyOptions {
  shop?: string;
  clientId?: string;
  clientSecret?: string;
  scope?: string;
  accessToken?: string;
  refreshToken?: string;
}

export interface FakeOperationContext {
  variables: Record<string, unknown>;
  store: FakeStore;
  call: FakeShopifyCall;
  /** `store.userErrors` for this operation (empty when none were set). */
  userErrors: FakeUserError[];
}

/** Returns the operation's `data` object. */
export type FakeOperationHandler = (ctx: FakeOperationContext) => Record<string, unknown>;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** `query Name(...)` / `mutation Name(...)` → `Name`; null for an anonymous document. */
export function operationName(document: string): string | null {
  return /^\s*(?:query|mutation)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(document)?.[1] ?? null;
}

export function fakeShopify(opts: FakeShopifyOptions = {}) {
  const store: FakeStore = {
    shop: opts.shop ?? "hui-dev-test.myshopify.com",
    clientId: opts.clientId ?? "fake-client-id",
    clientSecret: opts.clientSecret ?? "shpss_fake_client_secret",
    scope: opts.scope ?? "write_products,write_content,write_files",
    accessToken: opts.accessToken ?? "shpat_fake_access_0",
    refreshToken: opts.refreshToken ?? "shprt_fake_refresh_0",
    codes: new Set<string>(),
    accessTtlSeconds: 3600,
    refreshTtlSeconds: 90 * 24 * 60 * 60,
    rejectTokenRequests: false,
    oauthStatuses: [],
    graphqlStatuses: [],
    throttle: {
      maximumAvailable: 2000,
      currentlyAvailable: 2000,
      restoreRate: 100,
      requestedQueryCost: 10,
      throttledTimes: 0,
    },
    userErrors: {},
    data: {},
  };
  const calls: FakeShopifyCall[] = [];
  const handlers = new Map<string, FakeOperationHandler>();
  let issued = 0;
  /** Runs before each GraphQL request is answered: an owner's edit in Shopify admin between two calls. */
  let hook: ((call: FakeShopifyCall, store: FakeStore) => void) | null = null;
  /** Return a Response to answer a request yourself (fault injection), or undefined to pass. */
  let intercept: ((call: FakeShopifyCall) => Response | undefined | void) | null = null;

  const cost = (ran: boolean) => ({
    requestedQueryCost: store.throttle.requestedQueryCost,
    actualQueryCost: ran ? store.throttle.requestedQueryCost : null,
    throttleStatus: {
      maximumAvailable: store.throttle.maximumAvailable,
      currentlyAvailable: store.throttle.currentlyAvailable,
      restoreRate: store.throttle.restoreRate,
    },
  });

  const rotate = () => {
    issued += 1;
    store.accessToken = `shpat_fake_access_${issued}`;
    store.refreshToken = `shprt_fake_refresh_${issued}`;
  };

  function oauth(call: FakeShopifyCall): Response {
    const status = store.oauthStatuses.shift();
    if (status !== undefined) return json(status, { error: "fake_status" });
    const form = call.form ?? {};
    if (call.method !== "POST") return json(405, { error: "method_not_allowed" });
    if (form.client_id !== store.clientId || form.client_secret !== store.clientSecret) {
      return json(400, { error: "invalid_client" });
    }
    if (store.rejectTokenRequests) return json(400, { error: "invalid_request" });
    if (form.grant_type === "refresh_token") {
      if (!form.refresh_token || form.refresh_token !== store.refreshToken) return json(400, { error: "invalid_request" });
    } else {
      if (!form.code || !store.codes.delete(form.code)) return json(400, { error: "invalid_request" });
      if (form.expiring !== "1") {
        // A non-expiring offline token: no refresh token, no expiry.
        issued += 1;
        store.accessToken = `shpat_fake_access_${issued}`;
        return json(200, { access_token: store.accessToken, scope: store.scope });
      }
    }
    rotate();
    return json(200, {
      access_token: store.accessToken,
      scope: store.scope,
      expires_in: store.accessTtlSeconds,
      refresh_token: store.refreshToken,
      refresh_token_expires_in: store.refreshTtlSeconds,
    });
  }

  function graphql(call: FakeShopifyCall): Response {
    hook?.(call, store);
    const status = store.graphqlStatuses.shift();
    if (status !== undefined) {
      return status >= 300 && status < 400
        ? new Response(null, { status, headers: { location: `https://${store.shop}/admin/auth/login` } })
        : json(status, { errors: "fake status" });
    }
    if (call.method !== "POST") return json(405, { errors: "Method not allowed" });
    if (call.token !== store.accessToken) {
      return json(401, { errors: "[API] Invalid API key or access token (unrecognized login or wrong password)" });
    }
    if (store.throttle.throttledTimes > 0) {
      store.throttle.throttledTimes -= 1;
      return json(200, {
        errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
        extensions: { cost: cost(false) },
      });
    }
    const name = call.operation;
    const handler = name ? handlers.get(name) : undefined;
    if (!handler) {
      return json(200, {
        errors: [{ message: `fake Shopify has no handler for ${name ?? "an anonymous operation"}`, extensions: { code: "FAKE_NO_HANDLER" } }],
        extensions: { cost: cost(false) },
      });
    }
    const data = handler({
      variables: call.variables ?? {},
      store,
      call,
      userErrors: (name && store.userErrors[name]) || [],
    });
    return json(200, { data, extensions: { cost: cost(true) } });
  }

  const fetch: FetchLike = async (rawUrl, init) => {
    const url = new URL(rawUrl);
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const kind: FakeShopifyCall["kind"] =
      url.pathname === "/admin/oauth/access_token"
        ? "oauth"
        : url.pathname === `/admin/api/${FAKE_SHOPIFY_API_VERSION}/graphql.json`
          ? "graphql"
          : "other";
    const call: FakeShopifyCall = {
      method,
      url: rawUrl,
      host: url.host,
      path: url.pathname,
      kind,
      token: headers["x-shopify-access-token"] ?? null,
      form: null,
      operation: null,
      document: null,
      variables: null,
    };
    if (kind === "oauth" && init?.body) call.form = Object.fromEntries(new URLSearchParams(init.body));
    if (kind === "graphql" && init?.body) {
      const body = JSON.parse(init.body) as { query?: unknown; variables?: unknown };
      call.document = typeof body.query === "string" ? body.query : null;
      call.operation = call.document ? operationName(call.document) : null;
      call.variables = (body.variables as Record<string, unknown> | undefined) ?? null;
    }
    calls.push(call);
    if (url.protocol !== "https:" || url.host !== store.shop) {
      throw new Error(`fake Shopify got a request for another origin: ${url.origin}`);
    }
    const injected = intercept?.(call);
    if (injected) return injected;
    if (kind === "oauth") return oauth(call);
    if (kind === "graphql") return graphql(call);
    return json(404, { errors: "Not Found" });
  };

  return {
    fetch,
    calls,
    store,
    json,
    /** Registers (or replaces) the answer to one GraphQL operation, by its name. */
    on: (operation: string, handler: FakeOperationHandler) => {
      handlers.set(operation, handler);
    },
    setHook: (fn: typeof hook) => {
      hook = fn;
    },
    setIntercept: (fn: typeof intercept) => {
      intercept = fn;
    },
    /** A fresh authorization code the token endpoint will accept once. */
    issueCode: (code = `fake-code-${store.codes.size + 1}`) => {
      store.codes.add(code);
      return code;
    },
    /** The store stops accepting the current access token (expired, or retired by a new grant); the refresh token still works. */
    expireAccessToken: () => {
      store.accessToken = `shpat_fake_expired_${++issued}`;
    },
    tokenCalls: () => calls.filter((c) => c.kind === "oauth"),
    graphqlCalls: () => calls.filter((c) => c.kind === "graphql"),
  };
}

export type FakeShopify = ReturnType<typeof fakeShopify>;
