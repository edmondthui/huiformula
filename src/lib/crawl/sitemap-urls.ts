import { DEFAULT_UA, SITEMAP_MAX_BYTES } from "./crawler";
import { readBody } from "./read-body";
import { allowAllRobots, parseRobots, type RobotsRules } from "./robots";
import { safeFetch, type FetchLike } from "./safe-fetch";
import { loadSitemaps } from "./sitemap";
import { canonicalizeLink, isSameSite, normalizeInputUrl } from "./url";

const MAX_REDIRECTS = 3;

/**
 * Reads a site's sitemap URLs live (the crawl does not persist them). Same root discovery as
 * crawlSite: robots.txt `Sitemap:` lines, else `${origin}/sitemap.xml`. Same-site URLs only,
 * deduplicated, in sitemap order. Never throws: on any failure it returns what it has, or [].
 */
export async function siteSitemapUrls(
  siteUrl: string,
  opts: { fetchImpl?: FetchLike; timeoutMs?: number; max?: number } = {},
): Promise<string[]> {
  const fetchImpl = opts.fetchImpl ?? safeFetch;
  const max = Math.max(0, opts.max ?? 500);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 10_000);

  const fetchText = async (url: string): Promise<string> => {
    let current = url;
    for (let hops = 0; ; hops++) {
      const res = await fetchImpl(current, {
        redirect: "manual",
        signal: controller.signal,
        headers: { "User-Agent": DEFAULT_UA, Accept: "application/xml,text/xml,text/plain;q=0.9,*/*;q=0.5" },
      });
      if (res.status >= 300 && res.status < 400 && res.headers.has("location")) {
        await res.body?.cancel().catch(() => undefined);
        if (hops >= MAX_REDIRECTS) throw new Error("too many redirects");
        const next = canonicalizeLink(res.headers.get("location") ?? "", current);
        if (next === null) throw new Error("invalid redirect location");
        if (!isSameSite(next, origin)) throw new Error("redirected off-site");
        current = next;
        continue;
      }
      if (res.status < 200 || res.status >= 300) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`HTTP ${res.status}`);
      }
      return (await readBody(res, SITEMAP_MAX_BYTES)).text;
    }
  };

  let origin: string;
  try {
    origin = normalizeInputUrl(siteUrl).origin;
  } catch {
    clearTimeout(timer);
    return [];
  }
  try {
    let robots: RobotsRules = allowAllRobots;
    try {
      robots = parseRobots(origin, await fetchText(`${origin}/robots.txt`), DEFAULT_UA);
    } catch {
      // no robots.txt: fall back to /sitemap.xml
    }
    const roots = robots.sitemaps.length > 0 ? robots.sitemaps : [`${origin}/sitemap.xml`];
    const { urls } = await loadSitemaps(roots, fetchText, (u) => isSameSite(u, origin));
    return urls.slice(0, max);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}
