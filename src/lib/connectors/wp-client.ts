/**
 * The only way HUI talks to a customer's WordPress: Basic auth with an Application Password,
 * https only, 20 s timeout, redirects never followed, and every request built on the
 * connection's own origin. Error messages are fixed copy (or a scrubbed message from the HUI
 * plugin), so the password can't end up in one.
 */
import { sanitizeError } from "@/lib/ai/providers";
import { readBody } from "@/lib/crawl/read-body";
import { BlockedRequestError, safeFetch, type FetchLike } from "@/lib/crawl/safe-fetch";
import { ConnectorError } from "./types";

export const WP_TIMEOUT_MS = 20_000;
export const REDIRECTED_MESSAGE = "WordPress redirected; check the site address.";
export const AUTH_MESSAGE = "WordPress didn't accept that username and application password.";
export const BLOCKED_MESSAGE = "HUI can't connect to that address.";
export const ADVANCED_FORBIDDEN_MESSAGE =
  "That WordPress user can't change canonical or noindex settings. Use an Administrator or Editor account.";

export const FORBIDDEN_MESSAGE = "WordPress didn't let that user do this.";
/** A 403 that isn't WordPress's own (no REST error code: an HTML block page, an empty body). */
export const FIREWALL_MESSAGE =
  "Your site refused HUI's request (HTTP 403). A firewall or security plugin may be blocking HUI. Allow requests from HUI-Connector to /wp-json/ and try again.";

/** Sent on every request HUI makes for a connected site, so a firewall rule or a log line can name it. */
export const CONNECTOR_USER_AGENT = "HUI-Connector/1.1 (+https://huiformula.com)";

/**
 * 403 codes that mean the login itself was rejected (WordPress core's application-password
 * errors). Any other coded 403 is a permission refusal for one request, and a 403 with no REST
 * code at all comes from something in front of WordPress (a firewall, a security plugin's block
 * page): neither says the password is wrong, so neither may mark a working connection as broken.
 */
export const AUTH_CODES = new Set([
  "rest_not_logged_in",
  // Security plugins send this when REST is blocked for the request's user (for example the
  // Authorization header was stripped): every request fails, not one item.
  "rest_cannot_access",
  "incorrect_password",
  "invalid_username",
  "invalid_email",
  "application_passwords_disabled",
  "application_passwords_disabled_for_user",
]);

export interface WpCredentials {
  wpUrl: string;
  wpUser: string;
  password: string;
}

/** An HTTP-level refusal from WordPress: `status` and, when the body had one, the REST error `code`. */
export class WpError extends ConnectorError {
  readonly status: number;
  readonly code: string | null;
  readonly data: unknown;

  constructor(
    message: string,
    status: number,
    code: string | null,
    opts: { transient?: boolean; authFailed?: boolean } = {},
    data: unknown = null,
  ) {
    super(message, opts);
    this.name = "WpError";
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

type Query = Record<string, string | number>;

export interface WpClient {
  /** `https://host`, no trailing slash. */
  origin: string;
  get<T = unknown>(route: string, query?: Query): Promise<T>;
  post<T = unknown>(route: string, body: Record<string, unknown>, query?: Query): Promise<T>;
  del<T = unknown>(route: string, query?: Query): Promise<T>;
  /**
   * A public file at the site root, fetched like a visitor would (no Authorization header).
   * Redirects are not followed: a 3xx comes back as its status with an empty body.
   */
  getPublic(file: PublicFile, query?: Query): Promise<{ status: number; text: string }>;
}

export type PublicFile = "/robots.txt" | "/llms.txt";
const PUBLIC_FILES: PublicFile[] = ["/robots.txt", "/llms.txt"];
/** Public files are small; a bigger reply is cut off rather than held in memory whole. */
const PUBLIC_MAX_BYTES = 200_000;
/** A REST reply bigger than this is refused (streamed and cut off, never held whole). */
export const REST_MAX_BYTES = 10_000_000;
export const TOO_LARGE_MESSAGE = "WordPress sent a reply too large for HUI to read.";

/** `https://host` for a connection URL; null unless it is exactly an https origin on the default port. */
export function wpOrigin(wpUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(wpUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return null;
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.hostname === "") return null;
  return `https://${url.hostname.toLowerCase()}`;
}

function plain(message: unknown, secrets: string[]): string {
  const text = typeof message === "string" ? message : "";
  return sanitizeError(text, secrets)
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

/**
 * `route` is a REST route such as `/wp/v2/posts/12` or `/hui/v1/status`.
 * Throws `ConnectorError`: transient for 5xx/429/network/timeout; `authFailed` for 401 and
 * for a 403 that rejects the login (see `AUTH_CODES`). A 403 without a REST error code is a
 * firewall's: not `authFailed`, not transient, with `FIREWALL_MESSAGE`.
 */
export function wpClient(conn: WpCredentials, fetch: FetchLike = safeFetch): WpClient {
  const parsedOrigin = wpOrigin(conn.wpUrl);
  if (!parsedOrigin) throw new ConnectorError("The WordPress address isn't valid.");
  const origin: string = parsedOrigin;
  const token = Buffer.from(`${conn.wpUser}:${conn.password}`, "utf8").toString("base64");
  const secrets = [conn.password, token];

  async function request<T>(
    method: "GET" | "POST" | "DELETE",
    route: string,
    query?: Query,
    body?: Record<string, unknown>,
  ): Promise<T> {
    if (!/^\/[A-Za-z0-9_\-/]+$/.test(route) || route.includes("//")) {
      throw new ConnectorError("HUI built a WordPress request it won't send.");
    }
    const url = new URL(`/wp-json${route}`, origin);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, String(v));
    if (url.origin !== origin) throw new ConnectorError("HUI built a WordPress request it won't send.");

    let res: Response;
    let text: string;
    let truncated = false;
    try {
      res = await fetch(url.toString(), {
        method,
        redirect: "manual",
        signal: AbortSignal.timeout(WP_TIMEOUT_MS),
        headers: {
          Authorization: `Basic ${token}`,
          Accept: "application/json",
          "User-Agent": CONNECTOR_USER_AGENT,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (res.status >= 300 && res.status < 400) {
        text = "";
      } else {
        ({ text, truncated } = await readBody(res, REST_MAX_BYTES));
      }
    } catch (err) {
      if (err instanceof BlockedRequestError) throw new ConnectorError(BLOCKED_MESSAGE);
      throw new ConnectorError("Could not reach WordPress.", { transient: true });
    }

    const { status } = res;
    if (status >= 300 && status < 400) throw new WpError(REDIRECTED_MESSAGE, status, null);
    if (truncated) throw new WpError(TOO_LARGE_MESSAGE, status, null);

    let json: unknown;
    let parsed = true;
    try {
      json = JSON.parse(text);
    } catch {
      parsed = false;
    }
    if (status >= 200 && status < 300) {
      if (!parsed) {
        throw new WpError("WordPress sent a reply HUI couldn't read.", status, null, { transient: true });
      }
      return json as T;
    }

    const err = parsed && json && typeof json === "object" ? (json as Record<string, unknown>) : {};
    const code = typeof err.code === "string" ? err.code : null;
    if (status === 403 && code === "hui_forbidden_advanced") {
      throw new WpError(ADVANCED_FORBIDDEN_MESSAGE, status, code);
    }
    if (status === 401) throw new WpError(AUTH_MESSAGE, status, code, { authFailed: true });
    if (status === 403) {
      // WordPress always answers a REST refusal with a JSON error code. Without one, the reply
      // came from a firewall or security plugin in front of it: the login may be fine.
      if (code === null) throw new WpError(FIREWALL_MESSAGE, status, null);
      const authFailed = AUTH_CODES.has(code);
      throw new WpError(authFailed ? AUTH_MESSAGE : FORBIDDEN_MESSAGE, status, code, { authFailed });
    }
    if (status === 429 || status >= 500) {
      throw new WpError(
        `WordPress isn't responding right now (HTTP ${status}).`,
        status,
        code,
        { transient: true },
        code?.startsWith("hui_") ? (err.data ?? null) : null,
      );
    }
    const detail = code?.startsWith("hui_") ? plain(err.message, secrets) : "";
    throw new WpError(
      detail ? `WordPress refused the change: ${detail}` : `WordPress refused the request (HTTP ${status}).`,
      status,
      code,
      {},
      err.data ?? null,
    );
  }

  async function getPublic(file: PublicFile, query?: Query): Promise<{ status: number; text: string }> {
    if (!PUBLIC_FILES.includes(file)) throw new ConnectorError("HUI built a WordPress request it won't send.");
    const url = new URL(file, origin);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, String(v));
    if (url.origin !== origin) throw new ConnectorError("HUI built a WordPress request it won't send.");
    try {
      const res = await fetch(url.toString(), {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(WP_TIMEOUT_MS),
        headers: { Accept: "text/plain", "User-Agent": CONNECTOR_USER_AGENT },
      });
      const text = res.status >= 300 && res.status < 400 ? "" : (await readBody(res, PUBLIC_MAX_BYTES)).text;
      return { status: res.status, text };
    } catch (err) {
      if (err instanceof BlockedRequestError) throw new ConnectorError(BLOCKED_MESSAGE);
      throw new ConnectorError(`Could not reach ${file} on the site.`, { transient: true });
    }
  }

  return {
    origin,
    getPublic,
    get: (route, query) => request("GET", route, query),
    post: (route, body, query) => request("POST", route, query, body),
    del: (route, query) => request("DELETE", route, query),
  };
}
