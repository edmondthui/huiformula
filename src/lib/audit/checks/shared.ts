import type { CrawlResult } from "@/lib/crawl/crawler";
import type { PageSnapshot } from "@/lib/crawl/types";

export const is2xx = (p: PageSnapshot): boolean => p.status >= 200 && p.status <= 299;

export const trimSlash = (u: string): string => u.replace(/\/+$/, "");

export const hasNoindex = (p: PageSnapshot): boolean =>
  /noindex/i.test(p.robotsMeta ?? "") || /noindex/i.test(p.xRobotsTag ?? "");

/** The crawl's first page: the one requested at startUrl, following its redirect chain to the final URL. */
export function findStartPage(crawl: CrawlResult, checked: PageSnapshot[]): PageSnapshot | null {
  const start = trimSlash(crawl.startUrl);
  const match = checked.find(
    (p) => trimSlash(p.url) === start || p.redirectChain.some((hop) => trimSlash(hop) === start),
  );
  return match ?? checked[0] ?? null;
}

export function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/** Groups URLs by a key, dropping missing keys, and returns only groups with 2+ URLs. */
export function duplicateGroups(pages: PageSnapshot[], keyOf: (p: PageSnapshot) => string | null): { key: string; urls: string[] }[] {
  const map = new Map<string, string[]>();
  for (const p of pages) {
    const key = keyOf(p);
    if (!key) continue;
    const list = map.get(key) ?? [];
    list.push(p.url);
    map.set(key, list);
  }
  return [...map.entries()].filter(([, urls]) => urls.length >= 2).map(([key, urls]) => ({ key, urls }));
}
