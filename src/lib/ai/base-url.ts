/**
 * The address of an AI provider that an account owner typed in (OpenAI-compatible providers).
 * It is untrusted: HUI's servers send requests to it, so it must be a public https host.
 *
 * Two layers:
 * - `isAllowedBaseUrl`: the shape of the address (https, default port, a public-looking host
 *   name, never an IP literal). Checked when the key is saved and again on every request.
 * - `guardedAiFetch`: the fetch the provider SDK is given for such a key. It resolves the host and
 *   refuses private or reserved addresses before the request, and again at connect time through
 *   `safeDispatcher`, so a DNS answer that changes in between (rebinding) can't reach one either.
 *   Redirects are never followed.
 *
 * Residual risk: this covers requests the SDK makes through the `fetch` it was given. A provider
 * package that opened a connection some other way would not be covered; none of the ones HUI
 * uses does.
 */
import { isIP } from "node:net";
import { BlockedRequestError, createSafeFetch, type FetchLike } from "@/lib/crawl/safe-fetch";

const PRIVATE_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain", ".lan", ".home.arpa"];

export function isAllowedBaseUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return false;
  // "localhost." is localhost: judge the name without its trailing dot.
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (host === "" || host.startsWith("[") || isIP(host) !== 0) return false; // every IP literal, private or not
  if (host === "localhost" || !host.includes(".")) return false; // single-label names resolve inside the network
  return !PRIVATE_SUFFIXES.some((s) => host.endsWith(s));
}

/** A `fetch` for the provider SDKs: only to an allowed address, private addresses refused, no redirects. */
export function createGuardedAiFetch(safe: FetchLike = createSafeFetch()): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!isAllowedBaseUrl(url)) throw new BlockedRequestError("blocked: address not allowed");
    const headers = init?.headers ? Object.fromEntries(new Headers(init.headers as HeadersInit).entries()) : undefined;
    const res = await safe(url, {
      redirect: "manual",
      ...(init?.method ? { method: init.method as "GET" | "POST" | "DELETE" } : {}),
      ...(headers ? { headers } : {}),
      ...(init?.body !== undefined && init.body !== null ? { body: init.body as string } : {}),
      ...(init?.signal ? { signal: init.signal } : {}),
    });
    if (res.status >= 300 && res.status < 400) throw new BlockedRequestError("blocked: redirect");
    return res;
  }) as typeof fetch;
}

export const guardedAiFetch: typeof fetch = createGuardedAiFetch();
