import { describe, expect, it } from "vitest";
import type { CrawlResult } from "@/lib/crawl/crawler";
import type { PageSnapshot } from "@/lib/crawl/types";
import { diffCrawl } from "@/lib/daily/diff";

function page(url: string, over: Partial<PageSnapshot> = {}): PageSnapshot {
  return {
    url,
    status: 200,
    redirectChain: [],
    contentType: "text/html",
    title: "Title",
    metaDescription: "desc",
    canonical: url,
    robotsMeta: null,
    xRobotsTag: null,
    h1: ["H1"],
    h2: [],
    h3: [],
    wordCount: 500,
    textSample: "",
    internalLinks: [],
    externalLinks: [],
    images: [],
    jsonLd: [],
    hreflang: [],
    lang: "en",
    contentHash: "h1",
    isHttps: true,
    mixedContent: [],
    truncated: false,
    ...over,
  };
}

function crawlOf(pages: PageSnapshot[], over: Partial<CrawlResult> = {}): CrawlResult {
  return {
    startUrl: "https://e.com/",
    origin: "https://e.com",
    pages,
    robotsTxt: { found: false, raw: null, blocksAll: false, blockedAiCrawlers: [] },
    sitemap: { found: false, urls: [], errors: [] },
    llmsTxt: { found: false },
    skipped: [],
    blocked: false,
    httpsRedirect: null,
    stats: { fetches: 0, notModified: 0, bytes: 0 },
    validators: new Map(),
    reused: new Set(),
    ...over,
  };
}

const A = "https://e.com/a";
const HOME = "https://e.com/";
const prevOf = (p: PageSnapshot) =>
  new Map([
    [p.url, p],
    [HOME, page(HOME)],
  ]);
const run = (before: PageSnapshot, after: PageSnapshot, full = false) =>
  diffCrawl(prevOf(before), crawlOf([after]), { full, maxPages: 100 });

describe("diffCrawl", () => {
  it("same contentHash, no validators: zero changes", () => {
    expect(run(page(A), page(A))).toEqual([]);
  });

  it("emits new_page, never a regression", () => {
    const out = diffCrawl(new Map(), crawlOf([page(A)]), { full: true, maxPages: 100 });
    expect(out).toEqual([{ url: A, kind: "new_page", before: null, after: 200, regression: false }]);
  });

  it("status 2xx to 5xx is a regression; 3xx to 2xx is not", () => {
    expect(run(page(A), page(A, { status: 500 }))).toMatchObject([
      { kind: "status_changed", before: 200, after: 500, regression: true },
    ]);
    expect(run(page(A, { status: 301 }), page(A))).toMatchObject([{ kind: "status_changed", regression: false }]);
  });

  it("noindex_added is a regression; noindex_removed is not", () => {
    expect(run(page(A), page(A, { robotsMeta: "noindex, follow" }))).toMatchObject([
      { kind: "noindex_added", regression: true },
    ]);
    expect(run(page(A, { xRobotsTag: "noindex" }), page(A))).toMatchObject([
      { kind: "noindex_removed", regression: false },
    ]);
  });

  it("title_changed is a regression only when the new title is empty", () => {
    expect(run(page(A), page(A, { title: "New" }))).toMatchObject([{ kind: "title_changed", regression: false }]);
    expect(run(page(A), page(A, { title: "" }))).toMatchObject([{ kind: "title_changed", regression: true }]);
    expect(run(page(A), page(A, { title: null }))).toMatchObject([{ kind: "title_changed", regression: true }]);
  });

  it("word_count_drop fires at >=30% drop from >=200 words", () => {
    const hit = run(page(A, { wordCount: 400 }), page(A, { wordCount: 280, contentHash: "h2" }));
    expect(hit.find((c) => c.kind === "word_count_drop")).toMatchObject({ before: 400, after: 280, regression: true });
    const small = run(page(A, { wordCount: 400 }), page(A, { wordCount: 281, contentHash: "h2" }));
    expect(small.map((c) => c.kind)).toEqual(["content_changed"]);
    const short = run(page(A, { wordCount: 100 }), page(A, { wordCount: 10, contentHash: "h2" }));
    expect(short.map((c) => c.kind)).toEqual(["content_changed"]);
  });

  it("jsonld_broken fires when a parsed block now has an error", () => {
    const ok = { raw: "{}", parsed: {}, error: null };
    const bad = { raw: "{", parsed: null, error: "bad" };
    const out = run(page(A, { jsonLd: [ok] }), page(A, { jsonLd: [bad] }));
    expect(out).toMatchObject([{ kind: "jsonld_broken", regression: true }]);
    expect(run(page(A, { jsonLd: [bad] }), page(A, { jsonLd: [bad] }))).toEqual([]);
  });

  it("emits meta, canonical, h1 and content changes as non-regressions", () => {
    const out = run(
      page(A),
      page(A, { metaDescription: "x", canonical: "https://e.com/z", h1: ["Other"], contentHash: "h2" }),
    );
    expect(out.map((c) => c.kind).sort()).toEqual(["canonical_changed", "content_changed", "h1_changed", "meta_changed"]);
    expect(out.every((c) => !c.regression)).toBe(true);
  });

  it("404 today is a removed_page regression", () => {
    const out = run(page(A), page(A, { status: 404 }));
    expect(out).toEqual([{ url: A, kind: "removed_page", before: 200, after: 404, regression: true }]);
  });

  it("absent from a full crawl, sitemap and links is removed_page", () => {
    const out = diffCrawl(prevOf(page(A)), crawlOf([page(HOME)]), { full: true, maxPages: 100 });
    expect(out).toEqual([{ url: A, kind: "removed_page", before: 200, after: null, regression: true }]);
  });

  it("absent page is not removed when not a full crawl, in sitemap, or linked", () => {
    const home = page(HOME);
    expect(diffCrawl(prevOf(page(A)), crawlOf([home]), { full: false, maxPages: 100 })).toEqual([]);
    const inMap = crawlOf([home], { sitemap: { found: true, urls: [A], errors: [] } });
    expect(diffCrawl(prevOf(page(A)), inMap, { full: true, maxPages: 100 })).toEqual([]);
    const linked = crawlOf([page(HOME, { internalLinks: [A] })]);
    expect(diffCrawl(prevOf(page(A)), linked, { full: true, maxPages: 100 })).toEqual([]);
  });

  it("page absent because of cap/error/robots skip is not removed_page", () => {
    for (const reason of ["cap", "error", "robots"] as const) {
      const c = crawlOf([page(HOME)], { skipped: [{ url: A, reason }] });
      expect(diffCrawl(prevOf(page(A)), c, { full: true, maxPages: 100 })).toEqual([]);
    }
  });

  it("a crawl that hit its page cap does not report absent pages as removed", () => {
    const pages = [page(HOME), page("https://e.com/b")];
    const removed = (maxPages: number) =>
      diffCrawl(prevOf(page(A)), crawlOf(pages), { full: true, maxPages }).filter((c) => c.kind === "removed_page");
    expect(removed(2)).toEqual([]);
    expect(removed(3)).toHaveLength(1);
  });

  it("a page that never was 2xx is not removed_page", () => {
    expect(run(page(A, { status: 404 }), page(A, { status: 404 }))).toEqual([]);
    const out = run(page(A, { status: 500 }), page(A, { status: 404 }));
    expect(out).toMatchObject([{ kind: "status_changed", before: 500, after: 404, regression: false }]);
    expect(run(page(A), page(A, { status: 410 }))).toEqual([
      { url: A, kind: "removed_page", before: 200, after: 410, regression: true },
    ]);
  });

  it("a never-2xx page absent from a full crawl is not removed_page", () => {
    const c = crawlOf([page(HOME)]);
    expect(diffCrawl(prevOf(page(A, { status: 404 })), c, { full: true, maxPages: 100 })).toEqual([]);
    const skipped = crawlOf([page(HOME)], { skipped: [{ url: A, reason: "cap" }] });
    expect(diffCrawl(prevOf(page(A, { status: 404 })), skipped, { full: true, maxPages: 100 })).toEqual([]);
  });

  it("sitemap lookup compares canonical forms", () => {
    const c = crawlOf([page(HOME)], { sitemap: { found: true, urls: ["https://e.com/a#frag"], errors: [] } });
    expect(diffCrawl(prevOf(page(A)), c, { full: true, maxPages: 100 })).toEqual([]);
  });

  it("jsonld_broken is per block: adding a bad block beside a good one does not fire", () => {
    const ok = { raw: "{}", parsed: {}, error: null };
    const bad = { raw: "{", parsed: null, error: "bad" };
    expect(run(page(A, { jsonLd: [ok] }), page(A, { jsonLd: [ok, bad] }))).toEqual([]);
    expect(run(page(A, { jsonLd: [ok, bad] }), page(A, { jsonLd: [bad, ok] }))).toMatchObject([
      { kind: "jsonld_broken", regression: true },
    ]);
    expect(run(page(A, { jsonLd: [ok] }), page(A, { jsonLd: [] }))).toEqual([]);
  });
});
