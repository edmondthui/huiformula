import type { FetchLike } from "@/lib/crawl/safe-fetch";

/**
 * An in-memory Shopify store behind a `FetchLike`: the OAuth token endpoint and the Admin
 * GraphQL endpoint. GraphQL operations are answered by handlers registered by operation name
 * (`on`); each task that adds a query or mutation registers its own here.
 *
 * Built in: the connector's handle lookups, SEO metafield reads, `metafieldsSet` and
 * `metafieldsDelete` (see `registerConnectorOperations`); body reads and updates, product media
 * and `fileUpdate` (see `registerContentOperations`); blogs, article create / lookup / hide (see
 * `registerArticleOperations`). There is no `articleDelete` handler: HUI never sends one. The
 * Billing API: `shop.plan`, the app's subscriptions, `appSubscriptionCreate` and
 * `appSubscriptionCancel` (see `registerBillingOperations`; state in `store.billing`).
 *
 * The Partner API (`https://partners.shopify.com/<partner id>/api/2026-10/graphql.json`) is
 * answered too, for the billing check: `store.partner` holds its token, the app and each
 * shop's `activeSubscription` (by shop gid; missing = no subscription).
 */

export const FAKE_SHOPIFY_API_VERSION = "2026-10";

export interface FakeShopifyCall {
  method: string;
  url: string;
  host: string;
  path: string;
  kind: "oauth" | "graphql" | "partner" | "other";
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

export const FAKE_PARTNER_HOST = "partners.shopify.com";

/** What the Partner API's `activeSubscription` answers for one shop. */
export interface FakeSubscription {
  /** The plan's handle, as `items[0].handle`. */
  handle: string;
  trialEndsAt: string | null;
  cancelAtEndOfCycle: boolean;
  /** `billingPeriod` (`AppPricingInterval`): `EVERY_30_DAYS` or `ANNUAL`. */
  billingPeriod: string;
  /** `currentBillingCycle.endTime` (ISO); null = no current billing cycle. */
  cycleEnd: string | null;
}

export interface FakePartner {
  orgId: string;
  appGid: string;
  /** The only Partner API token accepted. */
  token: string;
  /** By shop gid; a shop that isn't here has no subscription (`null`). */
  subscriptions: Map<string, FakeSubscription>;
  /** HTTP statuses for the next Partner API requests, one each. */
  statuses: number[];
  /** GraphQL `errors` for the next Partner API requests, one list each. */
  errors: { message: string }[][];
}

export type FakeObjectType = "product" | "collection" | "page" | "article";

/** A product, collection, page or blog article. */
export interface FakeObject {
  gid: string;
  type: FakeObjectType;
  id: number;
  handle: string;
  /** Handle of the article's blog; null for the other three types. */
  blog: string | null;
  /** By `namespace.key` (`global.title_tag`). A key that isn't there is a metafield never set. */
  metafields: Record<string, string>;
  /** A product's or collection's `descriptionHtml`, a page's or article's `body`. */
  body: string;
  /** A product's media, in order. */
  media: FakeMedia[];
  /** An article's title, creation time (ISO), visibility, summary HTML and author name. */
  title: string;
  createdAt: string;
  isPublished: boolean;
  summary: string | null;
  author: string | null;
}

/** One of the store's blogs. */
export interface FakeBlog {
  id: number;
  gid: string;
  title: string;
  handle: string;
}

/** One media file of a product. `url` is null for media that isn't an image (a video, a 3D model). */
export interface FakeMedia {
  id: string;
  alt: string | null;
  url: string | null;
}

/**
 * One `AppSubscription` as the Admin API keeps it (Billing API). Live shapes (2026-10, dev store):
 * a new charge is `PENDING` with `currentPeriodEnd` null; approved, it is `ACTIVE` with the end 30
 * days on; the amount comes back with one decimal (`"129.0"`).
 */
export interface FakeAppSubscription {
  id: string;
  name: string;
  status: "PENDING" | "ACTIVE" | "DECLINED" | "EXPIRED" | "FROZEN" | "CANCELLED" | "ACCEPTED";
  test: boolean;
  /** ISO, or null (a charge not yet approved). */
  currentPeriodEnd: string | null;
  /** As Shopify returns it (`"129.0"`). */
  amount: string;
  currencyCode: string;
  /** `EVERY_30_DAYS` or `ANNUAL`. */
  interval: string;
  /** How the charge was created (`STANDARD`, `APPLY_ON_NEXT_BILLING_CYCLE`); null when set by hand. */
  replacementBehavior: string | null;
  returnUrl: string | null;
}

/** The Billing API side of the store: `shop.plan`, the app's subscriptions and what create answers. */
export interface FakeBilling {
  /** `shop.plan.partnerDevelopment`. */
  partnerDevelopment: boolean;
  /**
   * Every subscription of the app in this store, whatever its status: `activeSubscriptions`
   * answers with all of them, so HUI must pick `ACTIVE` itself.
   */
  subscriptions: FakeAppSubscription[];
  /** The numeric id the next `appSubscriptionCreate` gives. */
  nextSubscriptionId: number;
  /** Overrides the `confirmationUrl` create returns (null answers none); undefined = Shopify's own form. */
  confirmationUrl?: (sub: FakeAppSubscription) => string | null;
}

const GID_TYPE: Record<FakeObjectType, string> = { product: "Product", collection: "Collection", page: "Page", article: "Article" };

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
  /** Products, collections, pages and articles, by gid. */
  objects: Map<string, FakeObject>;
  /** The store's blogs, in the order they were added. */
  blogs: FakeBlog[];
  /** The id the next `articleCreate` gives its article (13 digits, as real Shopify ids are). */
  nextArticleId: number;
  /**
   * Operations whose next replies are lost, by name: the handler runs (the store changes) and the
   * reply is `INTERNAL_SERVER_ERROR` with no data, as when Shopify saved it but failed answering.
   */
  lostReplies: Record<string, number>;
  /** What the store keeps of a body it is sent (a store that changes HTML on save); null keeps it as sent. */
  bodyFilter: ((html: string) => string) | null;
  /** What `shop { … }` answers (`HuiShopIdentity`, `HuiShopCheck`, `HuiShopRefresh`). */
  shopInfo: { id: string; name: string; myshopifyDomain: string; primaryHost: string };
  /** The Partner API side (billing). */
  partner: FakePartner;
  /** The Billing API side (Admin GraphQL): `HuiShopPlan`, `HuiAppSubscriptions`, `HuiAppSubscriptionCreate`, `HuiAppSubscriptionCancel`. */
  billing: FakeBilling;
  /** Free space for the objects later tasks keep. */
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
    objects: new Map<string, FakeObject>(),
    blogs: [],
    nextArticleId: 1_072_830_519_001,
    lostReplies: {},
    bodyFilter: null,
    shopInfo: {
      id: "gid://shopify/Shop/1",
      name: "HUI Dev Test",
      myshopifyDomain: opts.shop ?? "hui-dev-test.myshopify.com",
      primaryHost: "hui-dev-test.example",
    },
    partner: {
      orgId: "1234567",
      appGid: "gid://shopify/App/7654321",
      token: "prtapi_fake_partner_token",
      subscriptions: new Map(),
      statuses: [],
      errors: [],
    },
    billing: { partnerDevelopment: true, subscriptions: [], nextSubscriptionId: 29_000_000_001 },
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
    if (name && (store.lostReplies[name] ?? 0) > 0) {
      store.lostReplies[name] -= 1;
      return json(200, {
        data: null,
        errors: [{ message: "Internal error. Looks like something went wrong on our end.", extensions: { code: "INTERNAL_SERVER_ERROR" } }],
        extensions: { cost: cost(true) },
      });
    }
    return json(200, { data, extensions: { cost: cost(true) } });
  }

  /** The Partner API: token, then `HuiActiveSubscription` (the only operation HUI sends there). */
  function partner(call: FakeShopifyCall): Response {
    const p = store.partner;
    const status = p.statuses.shift();
    if (status !== undefined) return json(status, { errors: [{ message: "fake status" }] });
    if (call.method !== "POST") return json(405, { errors: [{ message: "Method not allowed" }] });
    if (call.token !== p.token) return json(401, { errors: [{ message: "Invalid access token" }] });
    const errors = p.errors.shift();
    if (errors) return json(200, { errors });
    if (call.operation !== "HuiActiveSubscription") {
      return json(200, { errors: [{ message: `fake Partner API has no handler for ${call.operation ?? "an anonymous operation"}` }] });
    }
    const v = call.variables ?? {};
    if (v.appId !== p.appGid) return json(200, { data: null, errors: [{ message: "App not found" }] });
    if (typeof v.shopId !== "string" || !/^gid:\/\/shopify\/Shop\/\d+$/.test(v.shopId)) {
      return json(200, { data: null, errors: [{ message: "Invalid id" }] });
    }
    const sub = p.subscriptions.get(v.shopId);
    return json(200, {
      data: {
        activeSubscription: sub
          ? {
              trialEndsAt: sub.trialEndsAt,
              cancelAtEndOfCycle: sub.cancelAtEndOfCycle,
              billingPeriod: sub.billingPeriod,
              currentBillingCycle: sub.cycleEnd === null ? null : { endTime: sub.cycleEnd },
              items: [{ handle: sub.handle }],
            }
          : null,
      },
    });
  }

  const fetch: FetchLike = async (rawUrl, init) => {
    const url = new URL(rawUrl);
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const kind: FakeShopifyCall["kind"] =
      url.host === FAKE_PARTNER_HOST
        ? url.pathname === `/${store.partner.orgId}/api/${FAKE_SHOPIFY_API_VERSION}/graphql.json`
          ? "partner"
          : "other"
        : url.pathname === "/admin/oauth/access_token"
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
    if ((kind === "graphql" || kind === "partner") && init?.body) {
      const body = JSON.parse(init.body) as { query?: unknown; variables?: unknown };
      call.document = typeof body.query === "string" ? body.query : null;
      call.operation = call.document ? operationName(call.document) : null;
      call.variables = (body.variables as Record<string, unknown> | undefined) ?? null;
    }
    calls.push(call);
    if (url.protocol !== "https:" || (url.host !== store.shop && url.host !== FAKE_PARTNER_HOST)) {
      throw new Error(`fake Shopify got a request for another origin: ${url.origin}`);
    }
    const injected = intercept?.(call);
    if (injected) return injected;
    if (kind === "oauth") return oauth(call);
    if (kind === "graphql") return graphql(call);
    if (kind === "partner") return partner(call);
    return json(404, { errors: "Not Found" });
  };

  registerConnectorOperations(handlers);
  registerContentOperations(handlers);
  registerShopOperations(handlers);
  registerArticleOperations(handlers);
  registerBillingOperations(handlers);

  return {
    fetch,
    calls,
    store,
    json,
    /** Adds a product, collection, page or article (an article needs its blog's handle). */
    addObject: (o: {
      type: FakeObjectType;
      id: number;
      handle: string;
      blog?: string;
      metafields?: Record<string, string>;
      body?: string;
      media?: FakeMedia[];
      title?: string;
      createdAt?: string;
      isPublished?: boolean;
    }): FakeObject => {
      const object: FakeObject = {
        gid: `gid://shopify/${GID_TYPE[o.type]}/${o.id}`,
        type: o.type,
        id: o.id,
        handle: o.handle,
        blog: o.type === "article" ? (o.blog ?? "news") : null,
        metafields: { ...o.metafields },
        body: o.body ?? "",
        media: (o.media ?? []).map((m) => ({ ...m })),
        title: o.title ?? o.handle,
        createdAt: o.createdAt ?? new Date().toISOString(),
        isPublished: o.isPublished ?? true,
        summary: null,
        author: null,
      };
      store.objects.set(object.gid, object);
      return object;
    },
    /** Adds a blog (`gid://shopify/Blog/<id>`). */
    addBlog: (b: { id: number; title: string; handle: string }): FakeBlog => {
      const blog = { ...b, gid: `gid://shopify/Blog/${b.id}` };
      store.blogs.push(blog);
      return blog;
    },
    /** The store's articles (in insertion order). */
    articles: () => [...store.objects.values()].filter((o) => o.type === "article"),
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
    partnerCalls: () => calls.filter((c) => c.kind === "partner"),
    /** Adds an app subscription as it stands in Shopify (defaults: an active HUI Starter monthly live charge). */
    addAppSubscription: (sub: Partial<FakeAppSubscription> = {}): FakeAppSubscription => {
      const s: FakeAppSubscription = {
        id: `gid://shopify/AppSubscription/${store.billing.nextSubscriptionId++}`,
        name: "HUI Starter",
        status: "ACTIVE",
        test: false,
        currentPeriodEnd: "2027-01-15T00:00:00Z",
        amount: "49.0",
        currencyCode: "USD",
        interval: "EVERY_30_DAYS",
        replacementBehavior: null,
        returnUrl: null,
        ...sub,
      };
      store.billing.subscriptions.push(s);
      return s;
    },
    /** A subscription by id; undefined when the store has none with it. */
    appSubscription: (id: string) => store.billing.subscriptions.find((s) => s.id === id),
    /**
     * The merchant approves a charge, as seen live: it becomes `ACTIVE` and any other active charge
     * `CANCELLED`. A `STANDARD` charge's cycle ends 30 days after `now`; an
     * `APPLY_ON_NEXT_BILLING_CYCLE` one takes the replaced charge's end.
     */
    approveAppSubscription: (id: string, now = new Date()) => {
      const sub = store.billing.subscriptions.find((s) => s.id === id);
      if (!sub) throw new Error(`fake Shopify has no subscription ${id}`);
      const old = store.billing.subscriptions.find((s) => s.status === "ACTIVE" && s.id !== id);
      if (old) old.status = "CANCELLED";
      sub.status = "ACTIVE";
      sub.currentPeriodEnd =
        sub.replacementBehavior === "APPLY_ON_NEXT_BILLING_CYCLE" && old?.currentPeriodEnd
          ? old.currentPeriodEnd
          : new Date(now.getTime() + 30 * 24 * 60 * 60_000).toISOString();
      return sub;
    },
    billingCalls: (operation?: string) =>
      calls.filter((c) => c.kind === "graphql" && (operation ? c.operation === operation : /^Hui(ShopPlan|AppSubscription)/.test(c.operation ?? ""))),
    /** The store has a HUI plan in Shopify (Partner API `activeSubscription`); null takes it away. */
    setSubscription: (sub: Partial<FakeSubscription> | null, shopGid = store.shopInfo.id) => {
      if (sub === null) store.partner.subscriptions.delete(shopGid);
      else store.partner.subscriptions.set(shopGid, { handle: "starter", trialEndsAt: null, cancelAtEndOfCycle: false, billingPeriod: "EVERY_30_DAYS", cycleEnd: null, ...sub });
    },
  };
}

/** The store itself: who it is (`saveInstallation`), a check that the token works, and a re-read of its name and domain. */
function registerShopOperations(handlers: Map<string, FakeOperationHandler>): void {
  const shop: FakeOperationHandler = ({ store }) => ({
    shop: {
      id: store.shopInfo.id,
      name: store.shopInfo.name,
      myshopifyDomain: store.shopInfo.myshopifyDomain,
      primaryDomain: { host: store.shopInfo.primaryHost },
    },
  });
  for (const name of ["HuiShopIdentity", "HuiShopCheck", "HuiShopRefresh"]) handlers.set(name, shop);
}

/** `handle:<h>` as Shopify's search reads it: a prefix match on the handle, so `about` also finds `about-us`. */
/**
 * Shopify's `handle:` search as the fake models it: `handle:<h>` matches by prefix, `handle:"<h>"`
 * exactly, and terms may be joined with ` OR `. Anything else matches nothing.
 */
function byHandleQuery(store: FakeStore, type: FakeObjectType, query: unknown, first: number): FakeObject[] {
  if (typeof query !== "string") return [];
  const terms = query.split(" OR ").map((t) => /^handle:(?:"([^"]+)"|([^\s"]+))$/.exec(t));
  if (terms.some((m) => m === null)) return [];
  const matches = (h: string) => terms.some((m) => (m![1] !== undefined ? h === m![1] : h.startsWith(m![2])));
  return [...store.objects.values()].filter((o) => o.type === type && matches(o.handle)).slice(0, first);
}

function registerConnectorOperations(handlers: Map<string, FakeOperationHandler>): void {
  const byHandle = (type: FakeObjectType) => (ctx: FakeOperationContext) =>
    [...ctx.store.objects.values()].find((o) => o.type === type && o.handle === ctx.variables.handle) ?? null;
  const idAndHandle = (o: FakeObject | null) => (o ? { id: o.gid, handle: o.handle } : null);

  handlers.set("HuiProductByHandle", (ctx) => ({ productByIdentifier: idAndHandle(byHandle("product")(ctx)) }));
  handlers.set("HuiCollectionByHandle", (ctx) => ({ collectionByIdentifier: idAndHandle(byHandle("collection")(ctx)) }));
  handlers.set("HuiPagesByHandle", (ctx) => ({
    pages: { nodes: byHandleQuery(ctx.store, "page", ctx.variables.query, 5).map(idAndHandle) },
  }));
  handlers.set("HuiArticlesByHandle", (ctx) => ({
    articles: {
      nodes: byHandleQuery(ctx.store, "article", ctx.variables.query, 10).map((o) => ({ id: o.gid, handle: o.handle, blog: { handle: o.blog } })),
    },
  }));

  for (const type of ["product", "collection", "page", "article"] as const) {
    // `product(id:)` given another type's gid finds nothing.
    handlers.set(`Hui${GID_TYPE[type]}SeoField`, (ctx) => {
      const o = ctx.store.objects.get(String(ctx.variables.id));
      if (!o || o.type !== type) return { [type]: null };
      const value = o.metafields[`global.${String(ctx.variables.key)}`];
      return { [type]: { id: o.gid, metafield: value === undefined ? null : { value } } };
    });
  }

  type MetafieldInput = { ownerId?: unknown; namespace?: unknown; key?: unknown; type?: unknown; value?: unknown };
  const inputs = (ctx: FakeOperationContext) => (Array.isArray(ctx.variables.metafields) ? (ctx.variables.metafields as MetafieldInput[]) : []);

  handlers.set("HuiMetafieldsSet", (ctx) => {
    if (ctx.userErrors.length > 0) return { metafieldsSet: { metafields: [], userErrors: ctx.userErrors } };
    const errors: FakeUserError[] = [];
    inputs(ctx).forEach((m, i) => {
      if (!ctx.store.objects.has(String(m.ownerId))) errors.push({ field: ["metafields", String(i), "ownerId"], message: "Owner does not exist." });
      else if (typeof m.value !== "string" || m.value.trim() === "") errors.push({ field: ["metafields", String(i), "value"], message: "Value can't be blank." });
      else if (m.type !== "single_line_text_field") errors.push({ field: ["metafields", String(i), "type"], message: "Type is invalid." });
    });
    // All or nothing, as Shopify does it.
    if (errors.length > 0) return { metafieldsSet: { metafields: [], userErrors: errors } };
    const metafields = inputs(ctx).map((m) => {
      ctx.store.objects.get(String(m.ownerId))!.metafields[`${String(m.namespace)}.${String(m.key)}`] = String(m.value);
      return { namespace: m.namespace, key: m.key, value: m.value };
    });
    return { metafieldsSet: { metafields, userErrors: [] } };
  });

  handlers.set("HuiMetafieldsDelete", (ctx) => {
    if (ctx.userErrors.length > 0) return { metafieldsDelete: { deletedMetafields: [], userErrors: ctx.userErrors } };
    // A metafield that isn't there is not an error: it comes back as null.
    const deletedMetafields = inputs(ctx).map((m) => {
      const o = ctx.store.objects.get(String(m.ownerId));
      const key = `${String(m.namespace)}.${String(m.key)}`;
      if (!o || !(key in o.metafields)) return null;
      delete o.metafields[key];
      return { ownerId: m.ownerId, namespace: m.namespace, key: m.key };
    });
    return { metafieldsDelete: { deletedMetafields, userErrors: [] } };
  });
}

const BODY_FIELD: Record<FakeObjectType, "descriptionHtml" | "body"> = { product: "descriptionHtml", collection: "descriptionHtml", page: "body", article: "body" };

/** Body reads and updates of the four object types, a product's media list, and `fileUpdate` (alt text only). */
function registerContentOperations(handlers: Map<string, FakeOperationHandler>): void {
  const record = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  const find = (store: FakeStore, type: FakeObjectType, id: unknown): FakeObject | null => {
    const o = store.objects.get(String(id));
    return o && o.type === type ? o : null;
  };

  for (const type of ["product", "collection", "page", "article"] as const) {
    const field = BODY_FIELD[type];
    handlers.set(`Hui${GID_TYPE[type]}Body`, (ctx) => {
      const o = find(ctx.store, type, ctx.variables.id);
      return { [type]: o ? { id: o.gid, [field]: o.body } : null };
    });

    // Where each mutation carries the id and the body: `product: {…}`, `collection: {…}`, or `id` beside `page` / `article`.
    const input = (v: Record<string, unknown>): { id: unknown; fields: Record<string, unknown> } => {
      if (type === "product" || type === "collection") return { id: record(v[type]).id, fields: record(v[type]) };
      return { id: v.id, fields: record(v[type]) };
    };
    // The arguments the mutation has in 2026-10, exactly as it must declare and pass them (the whole
    // variable list and the whole argument list, not a substring); any other shape is refused as Shopify would.
    const byInput = type === "product" || type === "collection";
    const expectedVars = byInput ? `$${type}: ${GID_TYPE[type]}UpdateInput!` : `$id: ID!, $${type}: ${GID_TYPE[type]}UpdateInput!`;
    const expectedArgs = byInput ? `${type}: $${type}` : `id: $id, ${type}: $${type}`;
    const shapeOf = (document: string): { vars: string | null; args: string | null } => ({
      vars: /^\s*mutation\s+\w+\s*\(([^)]*)\)/.exec(document)?.[1].replace(/\s+/g, " ").trim() ?? null,
      args: new RegExp(`\\b${type}Update\\s*\\(([^)]*)\\)`).exec(document)?.[1].replace(/\s+/g, " ").trim() ?? null,
    });
    const allowed = type === "product" || type === "collection" ? [type] : ["id", type];
    const payload = `${type}Update`;
    handlers.set(`Hui${GID_TYPE[type]}BodyUpdate`, (ctx) => {
      const refused = (userErrors: FakeUserError[]) => ({ [payload]: { [type]: null, userErrors } });
      if (ctx.userErrors.length > 0) return refused(ctx.userErrors);
      const document = ctx.call.document ?? "";
      const shape = shapeOf(document);
      if (shape.vars !== expectedVars || shape.args !== expectedArgs || Object.keys(ctx.variables).some((k) => !allowed.includes(k))) {
        throw new Error(`fake Shopify: ${payload} was called with arguments the 2026-10 schema doesn't have`);
      }
      const { id, fields } = input(ctx.variables);
      const o = find(ctx.store, type, id);
      if (!o) return refused([{ field: ["id"], message: `${GID_TYPE[type]} does not exist` }]);
      const body = fields[field];
      if (typeof body !== "string") return refused([{ field: [field], message: "Body is missing." }]);
      o.body = ctx.store.bodyFilter ? ctx.store.bodyFilter(body) : body;
      return { [payload]: { [type]: { id: o.gid, [field]: o.body }, userErrors: [] } };
    });
  }

  handlers.set("HuiProductMedia", (ctx) => {
    const o = find(ctx.store, "product", ctx.variables.id);
    if (!o) return { product: null };
    const nodes = o.media.slice(0, 50).map((m) => (m.url === null ? { id: m.id, alt: m.alt } : { id: m.id, alt: m.alt, image: { url: m.url } }));
    return { product: { id: o.gid, media: { nodes, pageInfo: { hasNextPage: o.media.length > 50 } } } };
  });

  handlers.set("HuiFileUpdate", (ctx) => {
    if (ctx.userErrors.length > 0) return { fileUpdate: { files: [], userErrors: ctx.userErrors } };
    const files = Array.isArray(ctx.variables.files) ? (ctx.variables.files as { id?: unknown; alt?: unknown }[]) : [];
    const all = [...ctx.store.objects.values()].flatMap((o) => o.media);
    const found = files.map((f) => all.find((m) => m.id === f.id));
    // All or nothing, as Shopify does it.
    if (found.some((m) => !m)) return { fileUpdate: { files: [], userErrors: [{ field: ["files"], message: "File does not exist." }] } };
    files.forEach((f, i) => {
      if (typeof f.alt === "string") found[i]!.alt = f.alt;
    });
    return { fileUpdate: { files: found.map((m) => ({ id: m!.id, alt: m!.alt })), userErrors: [] } };
  });
}

/**
 * Blogs and HUI's own articles: the blog list for the picker, `articleCreate`, the lookup by
 * handle a publish uses to adopt an article an earlier attempt created, an article's state, and
 * `articleUpdate` hiding one (visibility and handle only). Handles are unique within a blog:
 * `articleCreate` with a taken handle gets the next free `-<n>` one, `articleUpdate` to a taken
 * handle is a `TAKEN` user error.
 */
function registerArticleOperations(handlers: Map<string, FakeOperationHandler>): void {
  const record = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  const articleIn = (store: FakeStore, id: unknown): FakeObject | null => {
    const o = store.objects.get(String(id));
    return o && o.type === "article" ? o : null;
  };
  const taken = (store: FakeStore, blog: string, handle: string, except: string | null) =>
    [...store.objects.values()].some((o) => o.type === "article" && o.blog === blog && o.handle === handle && o.gid !== except);

  handlers.set("HuiBlogs", (ctx) => {
    if (!/blogs\(first: 50, sortKey: ID\)/.test(ctx.call.document ?? "")) throw new Error("fake Shopify: HuiBlogs must ask for the first 50 blogs by id");
    const nodes = [...ctx.store.blogs].sort((a, b) => a.id - b.id).slice(0, 50).map((b) => ({ id: b.gid, title: b.title, handle: b.handle }));
    return { blogs: { nodes } };
  });

  handlers.set("HuiArticleCreate", (ctx) => {
    const refused = (userErrors: FakeUserError[]) => ({ articleCreate: { article: null, userErrors } });
    if (ctx.userErrors.length > 0) return refused(ctx.userErrors);
    const allowed = ["blogId", "title", "body", "handle", "summary", "author", "isPublished"];
    const input = record(ctx.variables.article);
    if (Object.keys(ctx.variables).some((k) => k !== "article") || Object.keys(input).some((k) => !allowed.includes(k))) {
      throw new Error("fake Shopify: articleCreate was called with fields HUI doesn't send");
    }
    const blog = ctx.store.blogs.find((b) => b.gid === input.blogId);
    if (!blog) return refused([{ field: ["article", "blogId"], message: "Blog does not exist" }]);
    const author = record(input.author);
    if (typeof author.name !== "string" || author.name === "") return refused([{ field: ["article", "author"], message: "Author can't be blank" }]);
    if (typeof input.title !== "string" || input.title === "") return refused([{ field: ["article", "title"], message: "Title can't be blank" }]);
    const wanted = typeof input.handle === "string" && input.handle !== "" ? input.handle : input.title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    let handle = wanted;
    for (let n = 1; taken(ctx.store, blog.handle, handle, null); n += 1) handle = `${wanted}-${n}`;
    const id = ctx.store.nextArticleId++;
    const o: FakeObject = {
      gid: `gid://shopify/Article/${id}`,
      type: "article",
      id,
      handle,
      blog: blog.handle,
      metafields: {},
      body: typeof input.body === "string" ? input.body : "",
      media: [],
      title: input.title,
      createdAt: new Date().toISOString(),
      isPublished: input.isPublished === true,
      summary: typeof input.summary === "string" ? input.summary : null,
      author: author.name,
    };
    ctx.store.objects.set(o.gid, o);
    return { articleCreate: { article: { id: o.gid, handle: o.handle, isPublished: o.isPublished, blog: { handle: blog.handle } }, userErrors: [] } };
  });

  handlers.set("HuiArticlesBySlug", (ctx) => ({
    articles: {
      nodes: byHandleQuery(ctx.store, "article", ctx.variables.query, 10).map((o) => ({
        id: o.gid,
        handle: o.handle,
        title: o.title,
        createdAt: o.createdAt,
        blog: { handle: o.blog },
      })),
    },
  }));

  handlers.set("HuiArticleState", (ctx) => {
    const o = articleIn(ctx.store, ctx.variables.id);
    return { article: o ? { id: o.gid, handle: o.handle, isPublished: o.isPublished } : null };
  });

  handlers.set("HuiArticleHide", (ctx) => {
    const refused = (userErrors: FakeUserError[]) => ({ articleUpdate: { article: null, userErrors } });
    if (ctx.userErrors.length > 0) return refused(ctx.userErrors);
    const input = record(ctx.variables.article);
    if (!(ctx.call.document ?? "").includes("articleUpdate(id: $id, article: $article)") || Object.keys(ctx.variables).some((k) => k !== "id" && k !== "article")) {
      throw new Error("fake Shopify: articleUpdate was called with arguments the 2026-10 schema doesn't have");
    }
    if (Object.keys(input).some((k) => !["isPublished", "handle", "redirectNewHandle"].includes(k))) {
      throw new Error("fake Shopify: hiding an article sent fields other than isPublished, handle and redirectNewHandle");
    }
    const o = articleIn(ctx.store, ctx.variables.id);
    if (!o) return refused([{ field: ["id"], message: "Article does not exist" }]);
    if (typeof input.handle === "string" && input.handle.length > 255) {
      return refused([{ field: ["article", "handle"], message: "Handle is too long (maximum is 255 characters)" }]);
    }
    if (typeof input.handle === "string" && taken(ctx.store, o.blog ?? "", input.handle, o.gid)) {
      return refused([{ field: ["article", "handle"], message: "Handle has already been taken" }]);
    }
    if (typeof input.handle === "string") o.handle = input.handle;
    if (typeof input.isPublished === "boolean") o.isPublished = input.isPublished;
    return { articleUpdate: { article: { id: o.gid, handle: o.handle, isPublished: o.isPublished }, userErrors: [] } };
  });
}

export type FakeShopify = ReturnType<typeof fakeShopify>;

/** Shopify's own amount form: one decimal at least (`"129.0"`, `"1290.0"`, `"49.5"`). */
function shopifyAmount(amount: unknown): string {
  const n = Number(amount);
  return Number.isFinite(n) ? (Number.isInteger(n) ? n.toFixed(1) : String(n)) : String(amount);
}

/** The Billing API: `shop.plan`, the app's subscriptions, create and cancel. */
function registerBillingOperations(handlers: Map<string, FakeOperationHandler>): void {
  const lineItems = (s: FakeAppSubscription) => [
    {
      plan: {
        pricingDetails: { __typename: "AppRecurringPricing", interval: s.interval, price: { amount: s.amount, currencyCode: s.currencyCode } },
      },
    },
  ];
  handlers.set("HuiShopPlan", ({ store }) => ({ shop: { plan: { partnerDevelopment: store.billing.partnerDevelopment } } }));
  handlers.set("HuiAppSubscriptions", ({ store }) => ({
    currentAppInstallation: {
      activeSubscriptions: store.billing.subscriptions.map((s) => ({
        id: s.id,
        name: s.name,
        status: s.status,
        test: s.test,
        currentPeriodEnd: s.currentPeriodEnd,
        lineItems: lineItems(s),
      })),
    },
    shop: { plan: { partnerDevelopment: store.billing.partnerDevelopment } },
  }));
  handlers.set("HuiAppSubscriptionCreate", ({ store, variables, userErrors }) => {
    if (userErrors.length > 0) return { appSubscriptionCreate: { appSubscription: null, confirmationUrl: null, userErrors } };
    const items = (variables.lineItems ?? []) as { plan?: { appRecurringPricingDetails?: { price?: { amount?: unknown; currencyCode?: unknown }; interval?: unknown } } }[];
    const details = items[0]?.plan?.appRecurringPricingDetails;
    const n = store.billing.nextSubscriptionId++;
    const sub: FakeAppSubscription = {
      id: `gid://shopify/AppSubscription/${n}`,
      name: String(variables.name),
      status: "PENDING",
      test: variables.test === true,
      currentPeriodEnd: null,
      amount: shopifyAmount(details?.price?.amount),
      currencyCode: String(details?.price?.currencyCode),
      interval: String(details?.interval ?? "EVERY_30_DAYS"),
      replacementBehavior: typeof variables.replacementBehavior === "string" ? variables.replacementBehavior : "STANDARD",
      returnUrl: typeof variables.returnUrl === "string" ? variables.returnUrl : null,
    };
    store.billing.subscriptions.push(sub);
    const handle = store.shop.replace(/\.myshopify\.com$/, "");
    const confirmationUrl = store.billing.confirmationUrl
      ? store.billing.confirmationUrl(sub)
      : `https://admin.shopify.com/store/${handle}/charges/hui/${n}/RecurringApplicationCharge/confirm_recurring_application_charge?signature=fake-signature-${n}`;
    return { appSubscriptionCreate: { appSubscription: { id: sub.id, status: sub.status }, confirmationUrl, userErrors: [] } };
  });
  handlers.set("HuiAppSubscriptionCancel", ({ store, variables, userErrors }) => {
    if (userErrors.length > 0) return { appSubscriptionCancel: { appSubscription: null, userErrors } };
    const sub = store.billing.subscriptions.find((s) => s.id === variables.id);
    if (!sub) return { appSubscriptionCancel: { appSubscription: null, userErrors: [{ field: ["id"], message: "Subscription not found" }] } };
    sub.status = "CANCELLED";
    return { appSubscriptionCancel: { appSubscription: { id: sub.id, status: sub.status }, userErrors: [] } };
  });
}
