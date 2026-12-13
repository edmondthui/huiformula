import type { CrawlResult } from "@/lib/crawl/crawler";
import { canonicalizeLink } from "@/lib/crawl/url";
import type { PageSnapshot } from "@/lib/crawl/types";
import type { ChangeKind } from "@/lib/db/schema";

export interface PageChange {
  url: string;
  kind: ChangeKind;
  before: unknown;
  after: unknown;
  regression: boolean;
}

const is2xx = (s: number) => s >= 200 && s < 300;
const isError = (s: number) => s >= 400;
const isGone = (s: number) => s === 404 || s === 410;
const hasNoindex = (p: PageSnapshot) => /noindex/i.test(`${p.robotsMeta ?? ""} ${p.xRobotsTag ?? ""}`);
/** A block that parsed before and is now present but broken, matched by position. */
const jsonLdBrokeAtSomeIndex = (before: PageSnapshot, after: PageSnapshot) =>
  before.jsonLd.some((b, i) => b.error === null && b.parsed !== null && (after.jsonLd[i]?.error ?? null) !== null);

function diffPage(before: PageSnapshot, after: PageSnapshot): PageChange[] {
  const url = after.url;
  const out: PageChange[] = [];
  const push = (kind: ChangeKind, b: unknown, a: unknown, regression = false) =>
    out.push({ url, kind, before: b, after: a, regression });

  // 2xx -> 404/410 is reported only as removed_page; a page that was never 2xx cannot be "removed".
  const goneFrom2xx = isGone(after.status) && is2xx(before.status);
  if (before.status !== after.status && !goneFrom2xx) {
    push("status_changed", before.status, after.status, is2xx(before.status) && isError(after.status));
  }
  if (goneFrom2xx) {
    push("removed_page", before.status, after.status, true);
  }
  // Field comparisons only mean something when both fetches returned a page.
  if (!is2xx(before.status) || !is2xx(after.status)) return out;

  if (before.title !== after.title) {
    push("title_changed", before.title, after.title, (after.title ?? "").trim() === "");
  }
  if (before.metaDescription !== after.metaDescription) {
    push("meta_changed", before.metaDescription, after.metaDescription);
  }
  if (before.canonical !== after.canonical) push("canonical_changed", before.canonical, after.canonical);

  const noindexBefore = hasNoindex(before);
  const noindexAfter = hasNoindex(after);
  if (!noindexBefore && noindexAfter) push("noindex_added", false, true, true);
  if (noindexBefore && !noindexAfter) push("noindex_removed", true, false);

  if (JSON.stringify(before.h1) !== JSON.stringify(after.h1)) push("h1_changed", before.h1, after.h1);

  // contentHash covers body text only; equal hashes mean no content-level change.
  if (before.contentHash !== after.contentHash) {
    const dropped = before.wordCount >= 200 && before.wordCount - after.wordCount >= before.wordCount * 0.3;
    if (dropped) push("word_count_drop", before.wordCount, after.wordCount, true);
    push("content_changed", before.contentHash, after.contentHash);
  }

  if (jsonLdBrokeAtSomeIndex(before, after)) {
    push("jsonld_broken", before.jsonLd.length, after.jsonLd.length, true);
  }
  return out;
}

/** Compares yesterday's stored pages with today's crawl. Pure. */
export function diffCrawl(
  prev: ReadonlyMap<string, PageSnapshot>,
  crawl: CrawlResult,
  opts: { full: boolean; maxPages: number },
): PageChange[] {
  const changes: PageChange[] = [];
  const today = new Map(crawl.pages.map((p) => [p.url, p]));

  for (const page of crawl.pages) {
    const before = prev.get(page.url);
    if (!before) {
      if (is2xx(page.status)) {
        changes.push({ url: page.url, kind: "new_page", before: null, after: page.status, regression: false });
      }
      continue;
    }
    changes.push(...diffPage(before, page));
  }

  // Absence proves nothing unless the crawl was complete: a cap or error skip, or a full page budget,
  // means some pages were never reached (and so their links never seen).
  const complete =
    crawl.pages.length < opts.maxPages && !crawl.skipped.some((s) => s.reason === "cap" || s.reason === "error");
  if (opts.full && complete) {
    // Sitemap <loc> values are raw strings; page URLs are canonicalized, so compare in canonical form.
    const sitemap = new Set(crawl.sitemap.urls.map((u) => canonicalizeLink(u, crawl.origin) ?? u));
    const skipped = new Set(crawl.skipped.map((s) => s.url));
    const linked = new Set(crawl.pages.flatMap((p) => p.internalLinks));
    for (const [url, before] of prev) {
      if (!is2xx(before.status) || today.has(url) || sitemap.has(url) || linked.has(url) || skipped.has(url)) continue;
      changes.push({ url, kind: "removed_page", before: before.status, after: null, regression: true });
    }
  }
  return changes;
}
