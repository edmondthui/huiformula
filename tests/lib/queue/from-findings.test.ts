import { describe, expect, it } from "vitest";
import type { PageSnapshot } from "@/lib/crawl/types";
import {
  deterministicDrafts,
  robotsWithoutAiBlocks,
  templateWithoutSiteName,
  type DraftSite,
  type DraftSpec,
  type SourceFinding,
} from "@/lib/queue/from-findings";

const ORIGIN = "https://shop.example";

function snap(url: string, over: Partial<PageSnapshot> = {}): PageSnapshot {
  return {
    url,
    status: 200,
    redirectChain: [],
    contentType: "text/html",
    title: "A page",
    metaDescription: null,
    canonical: null,
    robotsMeta: null,
    xRobotsTag: null,
    h1: [],
    h2: [],
    h3: [],
    wordCount: 300,
    textSample: "",
    internalLinks: [],
    externalLinks: [],
    images: [],
    jsonLd: [],
    hreflang: [],
    lang: "en",
    contentHash: "h",
    isHttps: true,
    mixedContent: [],
    truncated: false,
    ...over,
  };
}
const f = (code: string, url: string | null = null, evidence: Record<string, unknown> = {}): SourceFinding => ({ code, url, evidence });
const site = (over: Partial<DraftSite> = {}): DraftSite => ({ url: `${ORIGIN}/`, ...over });
const ofType = (specs: DraftSpec[], type: string) => specs.filter((s) => s.type === type);

describe("BROKEN_INTERNAL_LINK", () => {
  const page = snap(`${ORIGIN}/guide/`, { internalLinks: [`${ORIGIN}/gone/`, `${ORIGIN}/ok/`, `${ORIGIN}/dead`] });
  const finding = f("BROKEN_INTERNAL_LINK", page.url, {
    links: [
      { href: `${ORIGIN}/gone`, status: 404 },
      { href: `${ORIGIN}/dead`, status: 410 },
    ],
    count: 2,
  });

  it("makes one broken_link_fix per broken href, with the link as written on the page", () => {
    const specs = ofType(deterministicDrafts([finding], [page], site()), "broken_link_fix");
    expect(specs).toHaveLength(2);
    expect(specs[0]).toMatchObject({
      url: page.url,
      target: { linkHref: `${ORIGIN}/gone/` },
      reason: `Links to ${ORIGIN}/gone, which returns 404.`,
      findingCode: "BROKEN_INTERNAL_LINK",
    });
    expect(specs[1].reason).toBe(`Links to ${ORIGIN}/dead, which returns 410.`);
  });

  it("proposes the link's own text and records it as the anchor text", () => {
    const [spec] = deterministicDrafts([finding], [page], site());
    expect(spec.build(`<a href="${ORIGIN}/gone/">Old  offer</a>`)).toEqual({ value: "Old offer", target: { anchorText: "Old offer" } });
  });

  it("makes no item when the link is gone, has no text, or could not be read", () => {
    const [spec] = deterministicDrafts([finding], [page], site());
    expect(spec.build(null)).toBeNull();
    expect(spec.build(`<a href="${ORIGIN}/gone/"><img src="/x.png"></a>`)).toBeNull();
  });

  it("works from the snapshots alone when the finding carries no evidence (daily runs)", () => {
    const broken = snap(`${ORIGIN}/gone/`, { status: 404 });
    const specs = deterministicDrafts([f("BROKEN_INTERNAL_LINK", page.url)], [page, broken], site());
    expect(specs).toHaveLength(1);
    expect(specs[0]).toMatchObject({ target: { linkHref: `${ORIGIN}/gone/` }, reason: `Links to ${ORIGIN}/gone, which returns 404.` });
  });
});

describe("MISSING_CANONICAL", () => {
  it("proposes the page's own final URL", () => {
    const [spec] = deterministicDrafts([f("MISSING_CANONICAL", `${ORIGIN}/a/`)], [snap(`${ORIGIN}/a/`)], site());
    expect(spec).toMatchObject({ type: "canonical", url: `${ORIGIN}/a/`, reason: "Tells Google this is the main version of the page." });
    expect(spec.build(null)).toEqual({ value: `${ORIGIN}/a/` });
  });

  it("never proposes a self-canonical for a query-string variant", () => {
    expect(deterministicDrafts([f("MISSING_CANONICAL", `${ORIGIN}/a/?replytocom=12`)], [], site())).toEqual([]);
  });

  it("leaves a canonical that has been set since alone", () => {
    const [spec] = deterministicDrafts([f("MISSING_CANONICAL", `${ORIGIN}/a/`)], [], site());
    expect(spec.build(`${ORIGIN}/other/`)).toBeNull();
  });
});

describe("noindex", () => {
  it("NOINDEX_HOME proposes index on the home page", () => {
    const [spec] = deterministicDrafts([f("NOINDEX_HOME", `${ORIGIN}/`)], [], site());
    expect(spec).toMatchObject({ type: "noindex", url: `${ORIGIN}/`, reason: "Your home page is hidden from Google." });
    expect(spec.build("noindex")).toEqual({ value: "index" });
    expect(spec.build(null)).toEqual({ value: "index" });
    expect(spec.build("index")).toBeNull();
  });

  it("NOINDEX_PAGE makes no item", () => {
    expect(deterministicDrafts([f("NOINDEX_PAGE", `${ORIGIN}/b/`)], [], site())).toEqual([]);
  });
});

describe("robots.txt", () => {
  const robots = [
    "User-agent: *",
    "Disallow: /wp-admin/",
    "",
    "User-agent: GPTBot",
    "Disallow: /",
    "",
    "User-agent: ClaudeBot",
    "User-agent: CCBot",
    "Disallow: /",
    "",
    "User-agent: BadBot",
    "User-agent: PerplexityBot",
    "Disallow: /",
    "",
    "User-agent: Google-Extended",
    "Disallow: /private/",
    "",
    "Sitemap: https://shop.example/sitemap.xml",
  ].join("\n");

  it("removes only the AI crawlers' Disallow: / groups and keeps everything else", () => {
    expect(robotsWithoutAiBlocks(robots)).toBe(
      [
        "User-agent: *",
        "Disallow: /wp-admin/",
        "",
        "User-agent: BadBot",
        "Disallow: /",
        "",
        "User-agent: Google-Extended",
        "Disallow: /private/",
        "",
        "Sitemap: https://shop.example/sitemap.xml",
      ].join("\n"),
    );
  });

  it("AI_CRAWLERS_BLOCKED proposes the current text minus those groups, keeping the site's Sitemap lines", () => {
    const sitemaps = ["Sitemap: https://shop.example/sitemap.xml", "Sitemap: https://shop.example/news-sitemap.xml"];
    const [spec] = deterministicDrafts([f("AI_CRAWLERS_BLOCKED", null, { blockedAiCrawlers: ["GPTBot"] })], [], site({ robots: { served: robots, sitemaps } }));
    expect(spec).toMatchObject({ type: "robots_txt", url: `${ORIGIN}/`, findingCode: "AI_CRAWLERS_BLOCKED" });
    const out = spec.build(robots)!.value;
    expect(out).not.toMatch(/GPTBot|ClaudeBot|CCBot/);
    expect(out).toMatch(/User-agent: BadBot\nDisallow: \//);
    expect(out).toContain("Sitemap: https://shop.example/sitemap.xml");
    expect(out).toContain("Sitemap: https://shop.example/news-sitemap.xml");
  });

  it("starts from the served text when HUI stores none (WordPress builds robots.txt)", () => {
    const [spec] = deterministicDrafts([f("AI_CRAWLERS_BLOCKED")], [], site({ robots: { served: robots, sitemaps: [] } }));
    const out = spec.build(null)!.value;
    expect(out).toContain("User-agent: *\nDisallow: /wp-admin/");
    expect(out).not.toContain("GPTBot");
  });

  it("makes no robots item without robots information, or when nothing would change", () => {
    expect(deterministicDrafts([f("AI_CRAWLERS_BLOCKED")], [], site())).toEqual([]);
    const [spec] = deterministicDrafts([f("AI_CRAWLERS_BLOCKED")], [], site({ robots: { served: null, sitemaps: [] } }));
    expect(spec.build("User-agent: *\nDisallow: /\n")).toBeNull();
  });

  it("NO_ROBOTS proposes allow-all plus the known sitemap", () => {
    const [spec] = deterministicDrafts([f("NO_ROBOTS")], [], site({ robots: { served: null, sitemaps: ["Sitemap: https://shop.example/sitemap.xml"] } }));
    expect(spec.type).toBe("robots_txt");
    expect(spec.build(null)).toEqual({ value: "User-agent: *\nAllow: /\n\nSitemap: https://shop.example/sitemap.xml" });
    const [bare] = deterministicDrafts([f("NO_ROBOTS")], [], site({ robots: { served: null, sitemaps: [] } }));
    expect(bare.build(null)).toEqual({ value: "User-agent: *\nAllow: /" });
  });

  it("NO_ROBOTS makes no item once a robots.txt exists", () => {
    const [spec] = deterministicDrafts([f("NO_ROBOTS")], [], site({ robots: { served: "User-agent: *\nAllow: /", sitemaps: [] } }));
    expect(spec.build(null)).toBeNull();
  });

  it("ROBOTS_BLOCKS_ALL makes no item", () => {
    expect(deterministicDrafts([f("ROBOTS_BLOCKS_ALL")], [], site({ robots: { served: "User-agent: *\nDisallow: /", sitemaps: [] } }))).toEqual([]);
  });
});

describe("NO_LLMS_TXT", () => {
  const home = snap(`${ORIGIN}/`, {
    title: "Shop Example | Fresh coffee",
    metaDescription: "Fresh coffee roasted weekly.",
    jsonLd: [{ raw: "", parsed: { "@type": "WebSite", name: "Shop Example" }, error: null }],
  });
  const pages = [
    home,
    snap(`${ORIGIN}/beans/`, { title: "Beans [new]", metaDescription: "All our <beans>." }),
    snap(`${ORIGIN}/hidden/`, { robotsMeta: "noindex" }),
    snap(`${ORIGIN}/gone/`, { status: 404 }),
    snap(`${ORIGIN}/about/`, { title: null, metaDescription: null }),
  ];

  it("a page with max-image-preview:none (what SEO plugins print by default) is not taken for hidden", () => {
    const withPreview = pages.map((p) => (p.url === `${ORIGIN}/beans/` ? { ...p, robotsMeta: "index, follow, max-image-preview:none, max-snippet:-1" } : p));
    const [spec] = deterministicDrafts([f("NO_LLMS_TXT")], withPreview, site());
    const text = spec.build(null)!.value;
    expect(text).toContain(`${ORIGIN}/beans/`);
    expect(text).not.toContain(`${ORIGIN}/hidden/`);
  });

  it("builds llms.txt from the crawl: name, home description, indexable 2xx pages", () => {
    const [spec] = deterministicDrafts([f("NO_LLMS_TXT")], pages, site());
    expect(spec).toMatchObject({ type: "llms_txt", url: `${ORIGIN}/` });
    expect(spec.build(null)!.value).toBe(
      [
        "# Shop Example",
        "",
        "> Fresh coffee roasted weekly.",
        "",
        "## Pages",
        "",
        `- [Shop Example | Fresh coffee](${ORIGIN}/): Fresh coffee roasted weekly.`,
        `- [${ORIGIN}/about/](${ORIGIN}/about/)`,
        `- [Beans (new)](${ORIGIN}/beans/): All our beans.`,
      ].join("\n"),
    );
  });

  it("lists at most 50 pages", () => {
    const many = [home, ...Array.from({ length: 80 }, (_, i) => snap(`${ORIGIN}/p${String(i).padStart(2, "0")}/`, { title: `P${i}` }))];
    const [spec] = deterministicDrafts([f("NO_LLMS_TXT")], many, site());
    expect(spec.build(null)!.value.split("\n").filter((l) => l.startsWith("- ["))).toHaveLength(50);
  });

  it("leaves out pages with robots none or a canonical pointing elsewhere", () => {
    const extra = [
      home,
      snap(`${ORIGIN}/none/`, { robotsMeta: "none" }),
      snap(`${ORIGIN}/dup/`, { canonical: `${ORIGIN}/beans/` }),
      snap(`${ORIGIN}/self/`, { canonical: `${ORIGIN}/self` }),
    ];
    const out = deterministicDrafts([f("NO_LLMS_TXT")], extra, site())[0].build(null)!.value;
    expect(out).not.toContain("/none/");
    expect(out).not.toContain("/dup/");
    expect(out).toContain(`(${ORIGIN}/self/)`);
  });

  it("percent-encodes parentheses and spaces in link URLs", () => {
    const out = deterministicDrafts([f("NO_LLMS_TXT")], [home, snap(`${ORIGIN}/a_(b) c/`, { title: "Odd" })], site())[0].build(null)!.value;
    expect(out).toContain(`- [Odd](${ORIGIN}/a_%28b%29%20c/)`);
  });

  it("stops adding pages before the file gets too long, instead of dropping it", () => {
    const long = "x".repeat(150);
    const many = [home, ...Array.from({ length: 50 }, (_, i) => snap(`${ORIGIN}/p${String(i).padStart(2, "0")}/`, { title: long, metaDescription: long.repeat(2) }))];
    const [spec] = deterministicDrafts([f("NO_LLMS_TXT")], many, site());
    const out = spec.build(null)!.value;
    expect(out.length).toBeLessThanOrEqual(20_000);
    const count = out.split("\n").filter((l) => l.startsWith("- [")).length;
    expect(count).toBeGreaterThan(10);
    expect(count).toBeLessThan(51);
  });

  it("makes no item when an llms.txt exists now", () => {
    const [spec] = deterministicDrafts([f("NO_LLMS_TXT")], pages, site());
    expect(spec.build("# Existing")).toBeNull();
  });
});

describe("seo_template", () => {
  const posts = Array.from({ length: 5 }, (_, i) => `${ORIGIN}/post-${i}/`);
  const titles = posts.map((url, i) => f("TITLE_LENGTH", url, { title: `A very long post title number ${i} about fresh coffee beans | Shop Example`, length: 70 }));
  const postTypes = new Map(posts.map((u) => [u, "post" as const]));
  const homeSnap = snap(`${ORIGIN}/`, { jsonLd: [{ raw: "", parsed: { "@type": "WebSite", name: "shop example " }, error: null }] });
  const named = [homeSnap];

  it("proposes the post template without the site name when 5 post titles share the suffix", () => {
    const specs = deterministicDrafts(titles, named, site({ templates: true, objectTypes: postTypes }));
    expect(specs).toHaveLength(1);
    expect(specs[0]).toMatchObject({ type: "seo_template", url: `${ORIGIN}/`, target: { templateKey: "post" }, findingCode: "TITLE_LENGTH" });
    expect(specs[0].build("%%title%% %%page%% %%sep%% %%sitename%%")).toEqual({ value: "%%title%% %%page%%" });
    expect(specs[0].build("%title% %sep% %sitename%")).toEqual({ value: "%title%" });
    expect(specs[0].build("%%title%%")).toBeNull();
    expect(specs[0].build(null)).toBeNull();
  });

  it("needs five on the same kind, the same suffix, and template support", () => {
    expect(deterministicDrafts(titles.slice(0, 4), named, site({ templates: true, objectTypes: postTypes }))).toEqual([]);
    expect(deterministicDrafts(titles, named, site({ templates: false, objectTypes: postTypes }))).toEqual([]);
    const mixed = new Map(posts.map((u, i) => [u, i < 3 ? ("post" as const) : ("page" as const)]));
    expect(deterministicDrafts(titles, named, site({ templates: true, objectTypes: mixed }))).toEqual([]);
    const otherSuffix = titles.map((t, i) => (i === 0 ? f("TITLE_LENGTH", t.url, { title: "Something else - Other" }) : t));
    expect(deterministicDrafts(otherSuffix, named, site({ templates: true, objectTypes: postTypes }))).toEqual([]);
  });

  it("counts only titles that are too long", () => {
    const short = posts.map((url, i) => f("TITLE_LENGTH", url, { title: `Post ${i} | Shop Example`, length: 21 }));
    expect(deterministicDrafts(short, named, site({ templates: true, objectTypes: postTypes }))).toEqual([]);
  });

  it("needs the shared suffix to be the site's name", () => {
    const other = [snap(`${ORIGIN}/`, { jsonLd: [{ raw: "", parsed: { "@type": "WebSite", name: "Another Name" }, error: null }] })];
    expect(deterministicDrafts(titles, other, site({ templates: true, objectTypes: postTypes }))).toEqual([]);
    expect(deterministicDrafts(titles, [], site({ templates: true, objectTypes: postTypes }))).toEqual([]);
  });

  it("works from snapshot titles when the finding has no evidence (daily runs)", () => {
    const pages = posts.map((url, i) => snap(url, { title: `A very long post title number ${i} about fresh coffee beans | Shop Example` }));
    const bare = posts.map((url) => f("TITLE_LENGTH", url));
    expect(deterministicDrafts(bare, [...named, ...pages], site({ templates: true, objectTypes: postTypes }))).toHaveLength(1);
  });

  it("removes a leading site name too", () => {
    expect(templateWithoutSiteName("%%sitename%% %%sep%% %%title%%")).toBe("%%title%%");
  });
});
