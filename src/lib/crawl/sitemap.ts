/** The most URLs `loadSitemaps` collects. */
export const SITEMAP_MAX_URLS = 50_000;
const MAX_URLS = SITEMAP_MAX_URLS;
export const MAX_ROOT_SITEMAPS = 5;
export const MAX_SITEMAP_FETCHES = 20;

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Extracts <loc> values from a sitemap or sitemap index. Tolerant: regex-based, handles CDATA and entities. */
export function parseSitemapXml(xml: string): { isIndex: boolean; locs: string[] } {
  const isIndex = /<sitemapindex[\s>]/i.test(xml);
  const locs: string[] = [];
  // Linear scan: each indexOf moves forward only, and we stop at the first unclosed <loc>.
  const lower = xml.toLowerCase();
  let i = 0;
  while (locs.length < MAX_URLS) {
    const open = lower.indexOf("<loc", i);
    if (open === -1) break;
    const next = lower.charAt(open + 4);
    if (next !== ">" && !/\s/.test(next)) {
      i = open + 4; // e.g. <location>, not <loc>
      continue;
    }
    const gt = lower.indexOf(">", open);
    if (gt === -1) break;
    const close = lower.indexOf("</loc>", gt);
    if (close === -1) break;
    const inner = xml.slice(gt + 1, close).trim();
    const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(inner);
    const value = (cdata ? cdata[1]! : decodeEntities(inner)).trim();
    if (value) locs.push(value);
    i = close + 6;
  }
  return { isIndex, locs };
}

export interface SitemapLoad {
  found: boolean;
  urls: string[];
  errors: string[];
}

/**
 * Loads sitemaps starting from `roots`, following indexes one level deep. `fetchText` returns the
 * body text for a 2xx response, or throws with a short reason. URLs failing `accept` are dropped.
 */
export async function loadSitemaps(
  roots: string[],
  fetchText: (url: string) => Promise<string>,
  accept: (url: string) => boolean,
): Promise<SitemapLoad> {
  const urls = new Set<string>();
  const errors: string[] = [];
  let found = false;
  let fetches = 0;
  let dropped = 0;
  const attempted = new Set<string>();

  const loadOne = async (url: string, depth: number): Promise<void> => {
    if (attempted.has(url)) return;
    attempted.add(url);
    if (!accept(url)) {
      errors.push(`${url}: off-site sitemap ignored`);
      return;
    }
    if (fetches >= MAX_SITEMAP_FETCHES) {
      dropped++;
      return;
    }
    fetches++;
    let xml: string;
    try {
      xml = await fetchText(url);
    } catch (e) {
      errors.push(`${url}: ${e instanceof Error ? e.message : "fetch failed"}`);
      return;
    }
    const parsed = parseSitemapXml(xml);
    if (parsed.locs.length === 0 && !parsed.isIndex) {
      errors.push(`${url}: no URLs found`);
      return;
    }
    found = true;
    if (parsed.isIndex) {
      if (depth >= 1) {
        errors.push(`${url}: nested sitemap index ignored`);
        return;
      }
      for (const child of parsed.locs) await loadOne(child, depth + 1);
      return;
    }
    for (const loc of parsed.locs) {
      if (urls.size >= MAX_URLS) break;
      if (accept(loc)) urls.add(loc);
    }
  };

  const uniqueRoots = [...new Set(roots)];
  dropped += Math.max(0, uniqueRoots.length - MAX_ROOT_SITEMAPS);
  for (const root of uniqueRoots.slice(0, MAX_ROOT_SITEMAPS)) await loadOne(root, 0);
  if (dropped > 0) errors.push(`sitemap limit reached: ${dropped} not fetched`);
  return { found, urls: [...urls], errors };
}
