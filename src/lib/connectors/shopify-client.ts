/**
 * The only way HUI talks to a store's Admin API: GraphQL, on the shop's own myshopify host,
 * 20 s timeout, redirects never followed. Every thrown message is fixed copy, so a token can't
 * end up in one, and nothing here logs.
 *
 * Shopify meters GraphQL by query cost. Each reply says how many points are left and how fast
 * they come back; the client slows down before the bucket is empty and waits out a `THROTTLED`
 * reply by that rate.
 */
import { readBody } from "@/lib/crawl/read-body";
import { BlockedRequestError, safeFetch, type FetchLike } from "@/lib/crawl/safe-fetch";
import { SHOPIFY_RECONNECT_MESSAGE } from "./platform-copy";
import { isShopDomain } from "./shopify-oauth";
import { ConnectorError } from "./types";
import { CONNECTOR_USER_AGENT } from "./wp-client";

export const SHOPIFY_API_VERSION = "2026-10";
export const SHOPIFY_TIMEOUT_MS = 20_000;
export const SHOPIFY_MAX_BYTES = 10_000_000;

export const SHOPIFY_FORBIDDEN_MESSAGE =
  "Shopify didn't let HUI do this (HTTP 403). The app may be missing a permission, or Shopify blocked where the request came from.";
export const SHOPIFY_UNAVAILABLE_MESSAGE = "This Shopify store isn't available right now.";

const BAD_SHOP_MESSAGE = "HUI won't send a request to that store address.";
const UNREACHABLE_MESSAGE = "Could not reach Shopify.";
const REDIRECTED_MESSAGE = "Shopify redirected HUI's request.";
const TOO_LARGE_MESSAGE = "Shopify sent a reply too large for HUI to read.";
const UNREADABLE_MESSAGE = "Shopify sent a reply HUI couldn't read.";
const THROTTLED_MESSAGE = "Shopify is limiting HUI's requests right now.";
const INTERNAL_ERROR_MESSAGE = "Shopify had a problem running HUI's request.";
const GRAPHQL_ERROR_MESSAGE = "Shopify couldn't run HUI's request.";
const USER_ERROR_FALLBACK = "Shopify didn't accept this change.";
/** A reply that parsed but isn't the shape the query asked for. */
export const SHOPIFY_UNEXPECTED_MESSAGE = "Shopify sent a reply HUI didn't expect.";

/**
 * A handle HUI will look up: letters, digits, `-` and `_` only. Anything else (a space, a quote,
 * a colon) can't be a handle and would change the meaning of a `handle:<h>` search.
 */
export const SHOPIFY_HANDLE_RE = /^[\p{L}\p{N}\p{M}_-]{1,255}$/u;

/** The numeric id at the end of a Shopify gid; null when it isn't one, or the id isn't a positive safe integer. */
export function gidTail(gid: string): number | null {
  const m = /^gid:\/\/shopify\/[A-Za-z]+\/([1-9]\d*)$/.exec(gid);
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isSafeInteger(id) ? id : null;
}

/** A `THROTTLED` reply is waited out and retried this many times, then the error is transient. */
const MAX_THROTTLE_RETRIES = 2;
const THROTTLE_WAIT_MIN_S = 1;
const THROTTLE_WAIT_MAX_S = 10;
/** Under this many points left, the next request waits for them to come back first. */
const LOW_WATER_POINTS = 100;
const LOW_WATER_WAIT_MAX_S = 5;
/**
 * An HTTP 429 is retried only when `Retry-After` asks for at most this many seconds (and within
 * the same retry budget as `THROTTLED`); otherwise it is transient and the task's retry takes it.
 */
const RETRY_AFTER_MAX_S = 10;

/** `Retry-After` in whole milliseconds when it is a number of seconds within the bound; else null. */
function retryAfterMs(header: string | null): number | null {
  if (header === null || !/^\s*\d+(\.\d+)?\s*$/.test(header)) return null;
  const s = Number(header);
  return s <= RETRY_AFTER_MAX_S ? Math.max(THROTTLE_WAIT_MIN_S * 1000, Math.ceil(s * 1000)) : null;
}

/** A refusal from Shopify: the HTTP `status` and, for a GraphQL error, its `extensions.code`. */
export class ShopifyError extends ConnectorError {
  readonly status: number;
  readonly code: string | null;

  constructor(
    message: string,
    status: number,
    code: string | null = null,
    opts: { transient?: boolean; authFailed?: boolean } = {},
  ) {
    super(message, opts);
    this.name = "ShopifyError";
    this.status = status;
    this.code = code;
  }
}

export interface ShopifyClient {
  shopDomain: string;
  /** Runs one query or mutation and returns its `data`. `userErrors` are the caller's to check. */
  query<T = unknown>(document: string, variables?: Record<string, unknown>): Promise<T>;
}

/**
 * The first user error as plain text (tags stripped, at most 200 characters); null when there
 * are none. The connector throws a non-transient `ConnectorError` with it.
 */
export function userErrorMessage(errors: { message?: unknown }[] | undefined): string | null {
  if (!Array.isArray(errors) || errors.length === 0) return null;
  for (const e of errors) {
    if (typeof e?.message !== "string") continue;
    const text = e.message
      .replace(/<[^>]*>/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
    if (text) return text;
  }
  // Shopify refused the change but said nothing readable: still an error, never "no error".
  return USER_ERROR_FALLBACK;
}

/**
 * A mutation payload: refused with Shopify's first user error, or as unexpected when it has no
 * `userErrors` list at all.
 */
export function refuseUserErrors(payload: unknown): asserts payload is Record<string, unknown> {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload) || !Array.isArray((payload as Record<string, unknown>).userErrors)) {
    throw new ConnectorError(SHOPIFY_UNEXPECTED_MESSAGE);
  }
  const message = userErrorMessage((payload as { userErrors: { message?: unknown }[] }).userErrors);
  if (message !== null) throw new ConnectorError(message);
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

interface Bucket {
  available: number;
  restoreRate: number;
  seenAt: number;
}

interface Cost {
  requested: number | null;
  bucket: Bucket | null;
}

function readCost(json: Record<string, unknown>): Cost {
  const cost = (json.extensions as { cost?: Record<string, unknown> } | undefined)?.cost;
  const status = cost?.throttleStatus as Record<string, unknown> | undefined;
  const available = num(status?.currentlyAvailable);
  const restoreRate = num(status?.restoreRate);
  return {
    requested: num(cost?.requestedQueryCost),
    bucket: available !== null && restoreRate !== null ? { available, restoreRate, seenAt: Date.now() } : null,
  };
}

/** Whole seconds until `short` points are back at `rate` a second, kept within `min`..`max`. */
function waitSeconds(short: number, rate: number, min: number, max: number): number {
  const s = rate > 0 ? Math.ceil(short / rate) : max;
  return Math.min(max, Math.max(min, s));
}

/**
 * `getToken()` gives the store's current access token. After a 401 the client calls
 * `getToken({ rejected })` with the token Shopify just refused, so the token store refreshes
 * only if that is still the one it holds (another caller may already have refreshed), and
 * retries once. A second 401 is `authFailed`.
 *
 * Throws `ConnectorError`: transient for 429 (after waiting out a short `Retry-After`), 5xx,
 * network errors, timeouts, unreadable replies and a GraphQL `INTERNAL_SERVER_ERROR` that returned
 * no data; 403 is neither transient nor `authFailed` (a missing permission or Shopify's IP
 * allowlist, not a bad token).
 */
export function shopifyClient(opts: {
  shopDomain: string;
  getToken: (o?: { rejected?: string }) => Promise<string>;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}): ShopifyClient {
  const { shopDomain, getToken } = opts;
  if (!isShopDomain(shopDomain)) throw new ConnectorError(BAD_SHOP_MESSAGE);
  const fetch = opts.fetch ?? safeFetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const endpoint = `https://${shopDomain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;
  /** What the last reply said about the cost bucket; null when unknown or already waited for. */
  let bucket: Bucket | null = null;

  async function beforeRequest(): Promise<void> {
    const seen = bucket;
    if (!seen) return;
    const restored = seen.available + (seen.restoreRate * Math.max(0, Date.now() - seen.seenAt)) / 1000;
    if (restored >= LOW_WATER_POINTS) return;
    bucket = null;
    await sleep(waitSeconds(LOW_WATER_POINTS - restored, seen.restoreRate, 1, LOW_WATER_WAIT_MAX_S) * 1000);
  }

  async function send(
    token: string,
    body: string,
  ): Promise<{ status: number; text: string; truncated: boolean; retryAfter: string | null }> {
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(SHOPIFY_TIMEOUT_MS),
        headers: {
          "X-Shopify-Access-Token": token,
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": CONNECTOR_USER_AGENT,
        },
        body,
      });
      if (res.status >= 300 && res.status < 400) {
        // Never read, never followed: let the connection go.
        await res.body?.cancel().catch(() => undefined);
        return { status: res.status, text: "", truncated: false, retryAfter: null };
      }
      const { text, truncated } = await readBody(res, SHOPIFY_MAX_BYTES);
      return { status: res.status, text, truncated, retryAfter: res.headers.get("retry-after") };
    } catch (err) {
      // Nothing of the original error is kept: its message or cause could carry the request.
      if (err instanceof BlockedRequestError) throw new ConnectorError(BAD_SHOP_MESSAGE);
      throw new ConnectorError(UNREACHABLE_MESSAGE, { transient: true });
    }
  }

  async function query<T>(document: string, variables?: Record<string, unknown>): Promise<T> {
    const body = JSON.stringify(variables === undefined ? { query: document } : { query: document, variables });
    let token = await getToken();
    let refreshed = false;
    let throttledRetries = 0;

    for (;;) {
      await beforeRequest();
      const { status, text, truncated, retryAfter } = await send(token, body);

      if (status >= 300 && status < 400) throw new ShopifyError(REDIRECTED_MESSAGE, status);
      if (status === 401) {
        if (refreshed) throw new ShopifyError(SHOPIFY_RECONNECT_MESSAGE, status, null, { authFailed: true });
        refreshed = true;
        token = await getToken({ rejected: token });
        continue;
      }
      if (status === 403) throw new ShopifyError(SHOPIFY_FORBIDDEN_MESSAGE, status);
      if (status === 402 || status === 404 || status === 423) throw new ShopifyError(SHOPIFY_UNAVAILABLE_MESSAGE, status);
      if (status === 429 && throttledRetries < MAX_THROTTLE_RETRIES) {
        const wait = retryAfterMs(retryAfter);
        if (wait !== null) {
          throttledRetries += 1;
          bucket = null;
          await sleep(wait);
          continue;
        }
      }
      if (status === 429 || status >= 500) {
        throw new ShopifyError(`Shopify isn't responding right now (HTTP ${status}).`, status, null, { transient: true });
      }
      if (status < 200 || status >= 300) throw new ShopifyError(`Shopify refused HUI's request (HTTP ${status}).`, status);
      if (truncated) throw new ShopifyError(TOO_LARGE_MESSAGE, status);

      let json: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
        json = parsed as Record<string, unknown>;
      } catch {
        throw new ShopifyError(UNREADABLE_MESSAGE, status, null, { transient: true });
      }

      const cost = readCost(json);
      bucket = cost.bucket;

      const errors = Array.isArray(json.errors) ? (json.errors as { extensions?: { code?: unknown } }[]) : [];
      if (json.errors !== undefined && errors.length === 0) {
        // `errors` in a shape GraphQL doesn't use (a string, an empty list): the request did not run.
        throw new ShopifyError(GRAPHQL_ERROR_MESSAGE, status);
      }
      if (errors.length > 0) {
        const codes = errors.map((e) => (typeof e?.extensions?.code === "string" ? e.extensions.code : null));
        if (codes.includes("THROTTLED")) {
          if (throttledRetries >= MAX_THROTTLE_RETRIES) {
            throw new ShopifyError(THROTTLED_MESSAGE, status, "THROTTLED", { transient: true });
          }
          throttledRetries += 1;
          const short = cost.requested !== null && cost.bucket ? cost.requested - cost.bucket.available : 0;
          const rate = cost.bucket?.restoreRate ?? 0;
          // This wait covers the shortfall, so the low-water wait must not run on top of it.
          bucket = null;
          await sleep(waitSeconds(short, rate, THROTTLE_WAIT_MIN_S, rate > 0 ? THROTTLE_WAIT_MAX_S : THROTTLE_WAIT_MIN_S) * 1000);
          continue;
        }
        // Shopify's own fault and nothing ran (no data): worth another try. With data, part of the
        // request ran, so it stays a failure like every other error.
        if (codes.includes("INTERNAL_SERVER_ERROR") && (json.data === undefined || json.data === null)) {
          throw new ShopifyError(INTERNAL_ERROR_MESSAGE, status, "INTERNAL_SERVER_ERROR", { transient: true });
        }
        throw new ShopifyError(GRAPHQL_ERROR_MESSAGE, status, codes.find((c) => c !== null) ?? null);
      }

      if (typeof json.data !== "object" || json.data === null) {
        throw new ShopifyError(UNREADABLE_MESSAGE, status, null, { transient: true });
      }
      return json.data as T;
    }
  }

  return { shopDomain, query };
}
