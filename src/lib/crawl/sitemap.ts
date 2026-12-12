const MAX_URLS = 50_000;
const MAX_CHILD_SITEMAPS = 50;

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
  const re = /<loc[^>]*>([\s\S]*?)<\/loc>/gi;
  for (let m = re.exec(xml); m !== null && locs.length < MAX_URLS; m = re.exec(xml)) {
    const inner = m[1]!.trim();
    const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(inner);
    const value = (cdata ? cdata[1]! : decodeEntities(inner)).trim();
    if (value) locs.push(value);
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

  const loadOne = async (url: string, depth: number): Promise<void> => {
    if (!accept(url)) {
      errors.push(`${url}: off-site sitemap ignored`);
      return;
    }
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
      for (const child of parsed.locs.slice(0, MAX_CHILD_SITEMAPS)) await loadOne(child, depth + 1);
      return;
    }
    for (const loc of parsed.locs) {
      if (urls.size >= MAX_URLS) break;
      if (accept(loc)) urls.add(loc);
    }
  };

  for (const root of roots) await loadOne(root, 0);
  return { found, urls: [...urls], errors };
}
