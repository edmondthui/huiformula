const BASE = "https://huiformula.invalid";

/**
 * Returns `next` as a same-origin path (pathname + search + hash) or `fallback`.
 * Rejects absolute URLs, protocol-relative forms, backslashes, control characters and
 * encoded slash/backslash tricks that browsers or servers may normalise into another origin.
 */
export function safeRedirectPath(next: string | null | undefined, fallback: string): string {
  if (!next || !next.startsWith("/")) return fallback;
  if (/[\\\u0000-\u001f\u007f]/.test(next) || /%5c/i.test(next) || /^\/(%2f|%09|%0a|%0d)/i.test(next)) return fallback;
  let url: URL;
  try {
    url = new URL(next, BASE);
  } catch {
    return fallback;
  }
  if (url.origin !== BASE || url.pathname.startsWith("//")) return fallback;
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * Where the browser lands after signing in or verifying an email: the free-audit auto-request
 * page when there is an audit `url`, else `next` as a safe same-site path, else the dashboard.
 */
export function authDestination(url: string | null, next: string | null): string {
  if (url) return `/start?url=${encodeURIComponent(url)}`;
  return safeRedirectPath(next, "/dashboard");
}
