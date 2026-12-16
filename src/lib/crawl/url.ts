import { getDomain } from "tldts";

export class InvalidUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidUrlError";
  }
}

const HAS_HTTP_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
// Non-hierarchical schemes that must not be mistaken for a bare host.
const OPAQUE_SCHEME = /^(mailto|tel|javascript|data|blob|about|file|view-source):/i;

// Reserved / special-use / internal-only suffixes: never public websites, common SSRF targets.
const RESERVED_SUFFIXES = [
  "localhost", "internal", "local", "localdomain", "arpa", "test", "example",
  "invalid", "onion", "lan", "corp", "intranet", "private",
];

function stripTrailingDot(host: string): string {
  return host.endsWith(".") ? host.slice(0, -1) : host;
}

const PLAIN_HOST_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/**
 * A bare host name (no port, path, credentials or brackets) as the URL parser writes it:
 * lowercased, an internationalised name in its ASCII `xn--` form, without a trailing dot. Null
 * for anything that isn't a plain dotted host name.
 */
export function asciiHostName(raw: string): string | null {
  if (typeof raw !== "string" || raw === "" || /[\s/:?#@[\]\\%]/.test(raw)) return null;
  let host: string;
  try {
    host = new URL(`https://${raw}`).hostname;
  } catch {
    return null;
  }
  host = stripTrailingDot(host);
  return PLAIN_HOST_NAME.test(host) ? host : null;
}

/**
 * Normalizes user input into a crawl start URL. `domain` (registrable domain) is the
 * key for "one free audit per website", so anything that is not a public named host
 * (IP literals, localhost, intranet names) is rejected.
 */
export function normalizeInputUrl(input: string): {
  startUrl: string;
  origin: string;
  domain: string;
} {
  const trimmed = input.trim();
  if (trimmed === "") throw new InvalidUrlError("URL is empty");
  if (OPAQUE_SCHEME.test(trimmed)) throw new InvalidUrlError("Unsupported URL scheme");

  const withScheme = HAS_HTTP_SCHEME.test(trimmed) ? trimmed : `https://${trimmed}`;

  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new InvalidUrlError("Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new InvalidUrlError("Only http and https URLs are supported");
  }

  const host = stripTrailingDot(url.hostname.toLowerCase());
  if (host === "") throw new InvalidUrlError("URL has no host");
  // IPv6 literals are bracketed; all IPv4 forms are normalized to dotted-quad by URL.
  if (host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    throw new InvalidUrlError("IP addresses are not allowed");
  }
  if (RESERVED_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) {
    throw new InvalidUrlError("Local addresses are not allowed");
  }

  const domain = getDomain(host, { allowPrivateDomains: true });
  if (!domain) throw new InvalidUrlError("URL must have a public domain name");

  url.hostname = host;
  url.hash = "";
  url.username = "";
  url.password = "";

  return {
    startUrl: url.toString(),
    origin: `${url.protocol}//${url.host}`,
    domain,
  };
}

/** Resolves a link against a base, strips the hash. Null for non-http(s) or unparseable. */
export function canonicalizeLink(href: string, base: string): string | null {
  const trimmed = href.trim();
  if (trimmed === "") return null;
  let url: URL;
  try {
    url = new URL(trimmed, base);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.hostname === "") return null;
  url.hash = "";
  return url.toString();
}

function hostWithoutWww(host: string): string {
  const h = stripTrailingDot(host.toLowerCase());
  return h.startsWith("www.") ? h.slice(4) : h;
}

/** Same host, ignoring a leading "www." only. Other subdomains are different sites. */
export function isSameSite(url: string, origin: string): boolean {
  try {
    return hostWithoutWww(new URL(url).hostname) === hostWithoutWww(new URL(origin).hostname);
  } catch {
    return false;
  }
}
