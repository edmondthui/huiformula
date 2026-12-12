import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export type FetchLike = (
  url: string,
  init?: { redirect?: "manual"; signal?: AbortSignal; headers?: Record<string, string> },
) => Promise<Response>;

export class BlockedRequestError extends Error {
  constructor(message = "blocked: private address") {
    super(message);
    this.name = "BlockedRequestError";
  }
}

export type Resolver = (hostname: string) => Promise<string[]>;

function parseIPv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return nums.every((n) => n >= 0 && n <= 255) ? nums : null;
}

function isPrivateIPv4(o: number[]): boolean {
  const [a, b, c] = o as [number, number, number, number];
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64/10
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24
    (a === 192 && b === 0 && c === 2) || // TEST-NET-1
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast, reserved, broadcast
  );
}

/** Expands an IPv6 literal to 8 16-bit groups, or null if malformed. Handles an embedded dotted-quad tail. */
function parseIPv6(input: string): number[] | null {
  let ip = input;
  const zone = ip.indexOf("%");
  if (zone !== -1) ip = ip.slice(0, zone);
  const lastColon = ip.lastIndexOf(":");
  if (ip.includes(".")) {
    const v4 = parseIPv4(ip.slice(lastColon + 1));
    if (!v4) return null;
    const hex = (x: number, y: number) => ((x << 8) | y).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hex(v4[0]!, v4[1]!)}:${hex(v4[2]!, v4[3]!)}`;
  }
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const toGroups = (s: string) => (s === "" ? [] : s.split(":"));
  const head = toGroups(halves[0]!);
  const tail = halves.length === 2 ? toGroups(halves[1]!) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  const nums = groups.map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : NaN));
  return nums.length === 8 && nums.every((n) => !Number.isNaN(n)) ? nums : null;
}

const v4From = (hi: number, lo: number) => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];

/**
 * True if the address is loopback, private, link-local, CGNAT, multicast or otherwise
 * reserved. Unparseable input returns true (fail closed).
 */
export function isPrivateAddress(ip: string): boolean {
  const addr = ip.trim().replace(/^\[|\]$/g, "");
  const kind = isIP(addr);
  if (kind === 4) {
    const o = parseIPv4(addr);
    return o === null ? true : isPrivateIPv4(o);
  }
  if (kind === 6) {
    const g = parseIPv6(addr);
    if (g === null) return true;
    // ::ffff:a.b.c.d (IPv4-mapped): judge by the embedded v4.
    if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
      return isPrivateIPv4(v4From(g[6]!, g[7]!));
    }
    // 64:ff9b::/96 (NAT64): judge by the embedded v4.
    if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
      return isPrivateIPv4(v4From(g[6]!, g[7]!));
    }
    // 2002::/16 (6to4): embedded v4 is in groups 1-2.
    if (g[0] === 0x2002) return isPrivateIPv4(v4From(g[1]!, g[2]!));
    if ((g[0]! & 0xff00) === 0) return true; // ::/8 incl. ::, ::1, v4-compatible
    if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0]! & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
    if ((g[0]! & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

const defaultResolver: Resolver = async (hostname) =>
  (await lookup(hostname, { all: true })).map((r) => r.address);

/**
 * Builds a fetch that refuses non-http(s) URLs, ports other than 80/443, and any host that
 * resolves (to ANY address) into private/reserved space. It never follows redirects itself:
 * the caller handles Location so every hop passes through this check.
 */
export function createSafeFetch(deps: { resolve?: Resolver; fetchImpl?: typeof fetch } = {}): FetchLike {
  const resolve = deps.resolve ?? defaultResolver;
  const doFetch = deps.fetchImpl ?? fetch;
  return async (rawUrl, init) => {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new BlockedRequestError("blocked: invalid URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new BlockedRequestError("blocked: unsupported protocol");
    }
    const defaultPort = url.protocol === "https:" ? "443" : "80";
    const port = url.port === "" ? defaultPort : url.port;
    if (port !== "80" && port !== "443") throw new BlockedRequestError("blocked: port not allowed");

    const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
    let addresses: string[];
    if (isIP(host) !== 0) {
      addresses = [host];
    } else {
      try {
        addresses = await resolve(host);
      } catch {
        throw new Error("dns lookup failed");
      }
    }
    if (addresses.length === 0 || addresses.some(isPrivateAddress)) throw new BlockedRequestError();

    return doFetch(url.toString(), { ...init, redirect: "manual" });
  };
}

export const safeFetch: FetchLike = createSafeFetch();
