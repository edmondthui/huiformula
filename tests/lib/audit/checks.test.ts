import { describe, expect, it } from "vitest";
import type { CrawlResult } from "@/lib/crawl/crawler";
import type { PageSnapshot } from "@/lib/crawl/types";
import { runChecks } from "@/lib/audit/checks";

const words = (n: number) => n;

function makePage(overrides: Partial<PageSnapshot> = {}): PageSnapshot {
  return {
    url: "https://example.com/",
    status: 200,
    redirectChain: [],
    contentType: "text/html",
    title: "A perfectly reasonable page title here",
    metaDescription: "A perfectly reasonable meta description that is long enough to display well in search results.",
    canonical: "https://example.com/",
    robotsMeta: null,
    xRobotsTag: null,
    h1: ["Heading"],
    h2: [],
    h3: [],
    wordCount: words(500),
    textSample: "",
    internalLinks: [],
    externalLinks: [],
    images: [],
    jsonLd: [{ raw: "{}", parsed: { "@type": "Thing" }, error: null }],
    hreflang: [],
    lang: "en",
    contentHash: `hash-${Math.random()}`,
    isHttps: true,
    mixedContent: [],
    truncated: false,
    ...overrides,
  };
}

function makeCrawl(overrides: Partial<CrawlResult> = {}): CrawlResult {
  return {
    startUrl: "https://example.com/",
    origin: "https://example.com",
    pages: [makePage()],
    robotsTxt: { found: true, raw: "User-agent: *\nAllow: /", blocksAll: false, blockedAiCrawlers: [] },
    sitemap: { found: true, urls: [], errors: [] },
    llmsTxt: { found: true },
    skipped: [],
    blocked: false,
    httpsRedirect: true,
    stats: { fetches: 0, notModified: 0, bytes: 0 },
    validators: new Map(),
    reused: new Set(),
    ...overrides,
  };
}

const codes = (c: CrawlResult) => runChecks(c).findings.map((f) => f.code);
const find = (c: CrawlResult, code: string) => runChecks(c).findings.filter((f) => f.code === code);
const about = (path: string, o: Partial<PageSnapshot> = {}) => makePage({ url: `https://example.com${path}`, ...o });

describe("runChecks", () => {
  it("a healthy site yields no findings and measures every category except performance", () => {
    const r = runChecks(makeCrawl());
    expect(r.findings).toEqual([]);
    expect([...r.measured].sort()).toEqual(["aiReadiness", "content", "images", "onPage", "schema", "technical"]);
  });

  it("blocked crawl measures nothing and yields no findings", () => {
    const r = runChecks(makeCrawl({ blocked: true, robotsTxt: { found: false, raw: null, blocksAll: true, blockedAiCrawlers: [] } }));
    expect(r.findings).toEqual([]);
    expect(r.measured.size).toBe(0);
  });

  it("zero 2xx pages measures nothing and yields no findings", () => {
    const r = runChecks(makeCrawl({ pages: [makePage({ status: 500 })], sitemap: { found: false, urls: [], errors: [] } }));
    expect(r.findings).toEqual([]);
    expect(r.measured.size).toBe(0);
  });

  describe("technical", () => {
    it("BROKEN_PAGE", () => {
      const f = find(makeCrawl({ pages: [makePage(), about("/gone", { status: 404 })] }), "BROKEN_PAGE");
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ severity: "high", category: "technical", url: "https://example.com/gone" });
    });
    it("non-2xx pages are not page-checked", () => {
      expect(codes(makeCrawl({ pages: [makePage(), about("/gone", { status: 404, title: null })] }))).not.toContain("MISSING_TITLE");
    });
    it("REDIRECT_CHAIN needs 2+ hops", () => {
      expect(find(makeCrawl({ pages: [makePage({ redirectChain: ["a", "b"] })] }), "REDIRECT_CHAIN")).toHaveLength(1);
      expect(find(makeCrawl({ pages: [makePage({ redirectChain: ["a"] })] }), "REDIRECT_CHAIN")).toHaveLength(0);
    });
    it("NOINDEX_HOME via meta (case-insensitive) and via X-Robots-Tag", () => {
      expect(find(makeCrawl({ pages: [makePage({ robotsMeta: "NoIndex, follow" })] }), "NOINDEX_HOME")[0]?.severity).toBe("critical");
      expect(find(makeCrawl({ pages: [makePage({ xRobotsTag: "noindex" })] }), "NOINDEX_HOME")).toHaveLength(1);
    });
    it("NOINDEX_HOME follows the start page's redirect", () => {
      const home = makePage({ url: "https://example.com/home", redirectChain: ["https://example.com/"], robotsMeta: "noindex" });
      expect(find(makeCrawl({ pages: [about("/a"), home] }), "NOINDEX_HOME")).toHaveLength(1);
    });
    it("home page not checked (HTTP 500): no NOINDEX_HOME from another noindex page", () => {
      const pages = [makePage({ status: 500 }), about("/a", { robotsMeta: "noindex" })];
      expect(find(makeCrawl({ pages }), "NOINDEX_HOME")).toHaveLength(0);
    });
    it("home page not checked: an http:// non-home page is not NO_HTTPS, a short non-home page is THIN", () => {
      const pages = [
        makePage({ status: 500 }),
        makePage({ url: "http://example.com/a", isHttps: false }),
        about("/b", { wordCount: 100 }),
      ];
      expect(find(makeCrawl({ startUrl: "http://example.com/", pages, httpsRedirect: null }), "NO_HTTPS")).toHaveLength(0);
      expect(find(makeCrawl({ pages }), "THIN_CONTENT").map((f) => f.url)).toEqual(["https://example.com/b"]);
    });
    it("NOINDEX_PAGE only for noindex pages listed in the sitemap", () => {
      const pages = [makePage(), about("/a", { robotsMeta: "noindex" }), about("/b", { robotsMeta: "noindex" })];
      const f = find(makeCrawl({ pages, sitemap: { found: true, urls: ["https://example.com/a/"], errors: [] } }), "NOINDEX_PAGE");
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ url: "https://example.com/a", severity: "high" });
    });
    it("NO_SITEMAP", () => {
      expect(find(makeCrawl({ sitemap: { found: false, urls: [], errors: [] } }), "NO_SITEMAP")[0]?.severity).toBe("medium");
    });
    it("NO_ROBOTS", () => {
      expect(find(makeCrawl({ robotsTxt: { found: false, raw: null, blocksAll: false, blockedAiCrawlers: [] } }), "NO_ROBOTS")[0]?.severity).toBe("low");
    });
    it("ROBOTS_BLOCKS_ALL", () => {
      expect(find(makeCrawl({ robotsTxt: { found: true, raw: "", blocksAll: true, blockedAiCrawlers: [] } }), "ROBOTS_BLOCKS_ALL")[0]?.severity).toBe("critical");
    });
    it("NO_HTTPS via httpsRedirect false or http start page", () => {
      expect(find(makeCrawl({ httpsRedirect: false }), "NO_HTTPS")[0]?.severity).toBe("critical");
      const http = makePage({ url: "http://example.com/", isHttps: false });
      expect(find(makeCrawl({ startUrl: "http://example.com/", pages: [http], httpsRedirect: null }), "NO_HTTPS")).toHaveLength(1);
      expect(find(makeCrawl({ httpsRedirect: null }), "NO_HTTPS")).toHaveLength(0);
    });
    it("MIXED_CONTENT", () => {
      const f = find(makeCrawl({ pages: [makePage({ mixedContent: ["http://x/a.png"] })] }), "MIXED_CONTENT");
      expect(f[0]).toMatchObject({ severity: "medium", evidence: { resources: ["http://x/a.png"] } });
    });
    it("MISSING_CANONICAL", () => {
      expect(find(makeCrawl({ pages: [makePage({ canonical: null })] }), "MISSING_CANONICAL")[0]?.severity).toBe("low");
    });
  });

  describe("onPage", () => {
    it("MISSING_TITLE for null and blank", () => {
      expect(find(makeCrawl({ pages: [makePage({ title: null })] }), "MISSING_TITLE")[0]?.severity).toBe("high");
      expect(find(makeCrawl({ pages: [makePage({ title: "  " })] }), "MISSING_TITLE")).toHaveLength(1);
    });
    it("DUPLICATE_TITLE: one finding per group; missing titles do not group", () => {
      const pages = [makePage({ title: "Same title that is long enough ok" }), about("/a", { title: "Same title that is long enough ok" }), about("/b", { title: null }), about("/c", { title: null })];
      const f = find(makeCrawl({ pages }), "DUPLICATE_TITLE");
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ severity: "medium", url: "https://example.com/", evidence: { urls: ["https://example.com/", "https://example.com/a"] } });
    });
    it("TITLE_LENGTH outside 30-60 only", () => {
      expect(find(makeCrawl({ pages: [makePage({ title: "Too short" })] }), "TITLE_LENGTH")[0]).toMatchObject({ severity: "low", evidence: { title: "Too short", length: 9 } });
      expect(find(makeCrawl({ pages: [makePage({ title: "x".repeat(61) })] }), "TITLE_LENGTH")).toHaveLength(1);
      expect(find(makeCrawl({ pages: [makePage({ title: "x".repeat(30) })] }), "TITLE_LENGTH")).toHaveLength(0);
      expect(find(makeCrawl({ pages: [makePage({ title: "x".repeat(60) })] }), "TITLE_LENGTH")).toHaveLength(0);
      expect(find(makeCrawl({ pages: [makePage({ title: null })] }), "TITLE_LENGTH")).toHaveLength(0);
    });
    it("MISSING_META_DESC", () => {
      expect(find(makeCrawl({ pages: [makePage({ metaDescription: null })] }), "MISSING_META_DESC")[0]?.severity).toBe("medium");
    });
    it("DUPLICATE_META_DESC", () => {
      const d = "d".repeat(100);
      const f = find(makeCrawl({ pages: [makePage({ metaDescription: d }), about("/a", { metaDescription: d })] }), "DUPLICATE_META_DESC");
      expect(f).toHaveLength(1);
      expect(f[0]?.severity).toBe("low");
    });
    it("META_DESC_LENGTH outside 70-160", () => {
      expect(find(makeCrawl({ pages: [makePage({ metaDescription: "short" })] }), "META_DESC_LENGTH")[0]?.severity).toBe("low");
      expect(find(makeCrawl({ pages: [makePage({ metaDescription: "x".repeat(161) })] }), "META_DESC_LENGTH")).toHaveLength(1);
      expect(find(makeCrawl({ pages: [makePage({ metaDescription: "x".repeat(70) })] }), "META_DESC_LENGTH")).toHaveLength(0);
    });
    it("MISSING_H1 and MULTIPLE_H1", () => {
      expect(find(makeCrawl({ pages: [makePage({ h1: [] })] }), "MISSING_H1")[0]?.severity).toBe("medium");
      expect(find(makeCrawl({ pages: [makePage({ h1: ["a", "b"] })] }), "MULTIPLE_H1")[0]?.severity).toBe("low");
    });
    it("BROKEN_INTERNAL_LINK", () => {
      const pages = [makePage({ internalLinks: ["https://example.com/gone/", "https://example.com/ok"] }), about("/gone", { status: 404 })];
      const f = find(makeCrawl({ pages }), "BROKEN_INTERNAL_LINK");
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ severity: "high", url: "https://example.com/", evidence: { links: [{ href: "https://example.com/gone", status: 404 }] } });
    });
  });

  describe("content", () => {
    it("THIN_CONTENT, with severity medium", () => {
      const f = find(makeCrawl({ pages: [makePage(), about("/blog/a", { wordCount: 120 }), about("/blog/b", { wordCount: 400 })] }), "THIN_CONTENT");
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ severity: "medium", url: "https://example.com/blog/a" });
    });
    it("contact page is not thin", () => {
      const pages = [makePage(), about("/contact", { wordCount: 60 }), about("/privacy-policy", { wordCount: 100 }), about("/blog/a", { wordCount: 100 })];
      expect(find(makeCrawl({ pages }), "THIN_CONTENT").map((f) => f.url)).toEqual(["https://example.com/blog/a"]);
    });
    it("home page is not thin", () => {
      expect(find(makeCrawl({ pages: [makePage({ wordCount: 100 })] }), "THIN_CONTENT")).toHaveLength(0);
    });
    it("DUPLICATE_CONTENT groups by contentHash", () => {
      const pages = [makePage({ contentHash: "h" }), about("/a", { contentHash: "h" }), about("/b", { contentHash: "h" })];
      const f = find(makeCrawl({ pages }), "DUPLICATE_CONTENT");
      expect(f).toHaveLength(1);
      expect(f[0]?.evidence.urls).toHaveLength(3);
    });
    it("JS-rendered site yields one JS_RENDERED_CONTENT and zero THIN_CONTENT", () => {
      const pages = [makePage({ wordCount: 5 }), about("/a", { wordCount: 10 }), about("/b", { wordCount: 3 }), about("/c", { wordCount: 20 }), about("/d", { wordCount: 400 })];
      const r = runChecks(makeCrawl({ pages }));
      expect(r.findings.filter((f) => f.code === "JS_RENDERED_CONTENT")).toHaveLength(1);
      expect(r.findings.filter((f) => f.code === "JS_RENDERED_CONTENT")[0]?.severity).toBe("high");
      expect(r.findings.filter((f) => f.code === "THIN_CONTENT")).toHaveLength(0);
    });
    it("under 80% near-empty is not JS-rendered", () => {
      const pages = [makePage({ wordCount: 5 }), about("/a", { wordCount: 10 }), about("/b", { wordCount: 400 })];
      expect(codes(makeCrawl({ pages }))).not.toContain("JS_RENDERED_CONTENT");
    });
  });

  describe("schema", () => {
    it("NO_STRUCTURED_DATA when no page has valid JSON-LD", () => {
      expect(find(makeCrawl({ pages: [makePage({ jsonLd: [] })] }), "NO_STRUCTURED_DATA")[0]?.severity).toBe("medium");
    });
    it("INVALID_JSON_LD per page with a parse error", () => {
      const bad = { raw: "{", parsed: null, error: "Unexpected end" };
      const f = find(makeCrawl({ pages: [makePage({ jsonLd: [bad] }), about("/a")] }), "INVALID_JSON_LD");
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ severity: "high", url: "https://example.com/", evidence: { errors: ["Unexpected end"] } });
    });
  });

  describe("images", () => {
    it("MISSING_ALT counts null alts only; empty alt is decorative", () => {
      const images = [{ src: "/a.png", alt: null }, { src: "/b.png", alt: "" }, { src: "/c.png", alt: "ok" }];
      const f = find(makeCrawl({ pages: [makePage({ images })] }), "MISSING_ALT");
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ severity: "low", evidence: { count: 1, srcs: ["/a.png"] } });
    });
    it("MISSING_ALT is medium above 5 and evidence caps at 20 srcs", () => {
      const six = Array.from({ length: 6 }, (_, i) => ({ src: `/${i}.png`, alt: null }));
      expect(find(makeCrawl({ pages: [makePage({ images: six })] }), "MISSING_ALT")[0]?.severity).toBe("medium");
      const many = Array.from({ length: 30 }, (_, i) => ({ src: `/${i}.png`, alt: null }));
      const e = find(makeCrawl({ pages: [makePage({ images: many })] }), "MISSING_ALT")[0]!.evidence;
      expect(e.count).toBe(30);
      expect(e.srcs).toHaveLength(20);
    });
  });

  describe("aiReadiness", () => {
    it("AI_CRAWLERS_BLOCKED lists crawlers", () => {
      const f = find(makeCrawl({ robotsTxt: { found: true, raw: "", blocksAll: false, blockedAiCrawlers: ["GPTBot"] } }), "AI_CRAWLERS_BLOCKED");
      expect(f[0]).toMatchObject({ severity: "high", evidence: { blockedAiCrawlers: ["GPTBot"] } });
    });
    it("NO_LLMS_TXT", () => {
      expect(find(makeCrawl({ llmsTxt: { found: false } }), "NO_LLMS_TXT")[0]?.severity).toBe("low");
    });
  });
});
