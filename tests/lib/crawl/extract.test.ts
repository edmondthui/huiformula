import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractPage } from "@/lib/crawl/extract";

const fixture = (name: string) =>
  readFileSync(path.join(import.meta.dirname, "../../fixtures/pages", name), "utf8");

const run = (name: string, url = "https://example.com/blog/page") =>
  extractPage(
    {
      url,
      status: 200,
      redirectChain: [],
      contentType: "text/html",
      xRobotsTag: null,
      html: fixture(name),
      truncated: false,
    },
    "https://example.com",
  );

describe("extractPage (full.html)", () => {
  const p = run("full.html");

  it("extracts head metadata", () => {
    expect(p.title).toBe("Example Page Title");
    expect(p.metaDescription).toBe("A useful description.");
    expect(p.robotsMeta).toBe("index, follow");
    expect(p.canonical).toBe("https://example.com/blog/post");
    expect(p.lang).toBe("en-US");
    expect(p.isHttps).toBe(true);
  });

  it("extracts headings", () => {
    expect(p.h1).toEqual(["Main Heading"]);
    expect(p.h2).toEqual(["Sub One", "Sub Two"]);
    expect(p.h3).toEqual(["Deep"]);
  });

  it("extracts images with alt (null when absent, empty kept)", () => {
    expect(p.images).toEqual([
      { src: "https://example.com/img/a.png", alt: "Alpha" },
      { src: "http://example.com/img/b.png", alt: null },
      { src: "https://example.com/img/c.png", alt: "" },
    ]);
  });

  it("extracts hreflang", () => {
    expect(p.hreflang).toEqual([
      { lang: "en", href: "https://example.com/blog/post" },
      { lang: "fr", href: "https://example.com/fr/blog/post" },
    ]);
  });

  it("splits, resolves (honouring base href) and dedupes links", () => {
    expect(p.internalLinks).toEqual([
      "https://example.com/nav-link",
      "https://example.com/blog/post-two",
      "https://example.com/about",
      "https://www.example.com/contact",
    ]);
    expect(p.externalLinks).toEqual([
      "https://other.org/page",
      "https://blog.example.com/x",
    ]);
  });

  it("parses json-ld", () => {
    expect(p.jsonLd).toHaveLength(1);
    expect(p.jsonLd[0]!.parsed).toEqual({
      "@context": "https://schema.org",
      "@type": "Article",
      headline: "Hi",
    });
    expect(p.jsonLd[0]!.error).toBeNull();
  });

  it("finds mixed content on https pages", () => {
    expect([...p.mixedContent].sort()).toEqual(
      [
        "http://embed.example.org/frame",
        "http://example.com/img/b.png",
        "http://example.com/style.css",
      ].sort(),
    );
  });

  it("excludes script/style/nav/footer/noscript from word count (exact)", () => {
    // 7 heading words + 22 paragraph words; any leaked excluded text changes this.
    expect(p.wordCount).toBe(29);
  });

  it("passes through fetch metadata", () => {
    expect(p.status).toBe(200);
    expect(p.contentType).toBe("text/html");
    expect(p.truncated).toBe(false);
    expect(p.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("extractPage edge cases", () => {
  it("empty shell has low word count and null fields", () => {
    const p = run("empty-shell.html");
    expect(p.wordCount).toBeLessThan(50);
    expect(p.wordCount).toBe(0);
    expect(p.h1).toEqual([]);
    expect(p.canonical).toBeNull();
    expect(p.metaDescription).toBeNull();
    expect(p.lang).toBeNull();
  });

  it("broken json-ld gives parsed null with an error, valid one still parsed", () => {
    const p = run("broken-jsonld.html");
    expect(p.jsonLd).toHaveLength(2);
    expect(p.jsonLd[0]!.parsed).toBeNull();
    expect(p.jsonLd[0]!.error).toEqual(expect.any(String));
    expect(p.jsonLd[1]!.parsed).toEqual({ "@type": "WebSite" });
    expect(p.jsonLd[1]!.error).toBeNull();
  });

  it("no mixed content and isHttps false on http pages", () => {
    const p = run("full.html", "http://example.com/blog/page");
    expect(p.isHttps).toBe(false);
    expect(p.mixedContent).toEqual([]);
  });

  it("contentHash is stable across whitespace/case and differs on content", () => {
    const mk = (html: string) =>
      extractPage(
        { url: "https://example.com/", status: 200, redirectChain: [], contentType: "text/html", xRobotsTag: null, html, truncated: false },
        "https://example.com",
      );
    const a = mk("<body><p>Hello   World</p></body>");
    const b = mk("<body>\n<p>hello world</p>\n</body>");
    const c = mk("<body><p>hello there</p></body>");
    expect(a.contentHash).toBe(b.contentHash);
    expect(a.contentHash).not.toBe(c.contentHash);
  });

  it.each(["script", "style", "nav", "footer", "noscript"])(
    "does not count text inside <%s>",
    (tag) => {
      const mk = (html: string) =>
        extractPage(
          { url: "https://example.com/", status: 200, redirectChain: [], contentType: null, xRobotsTag: null, html, truncated: false },
          "https://example.com",
        );
      expect(mk(`<body><p>one two</p><${tag}>leaked words here</${tag}></body>`).wordCount).toBe(2);
    },
  );

  it("counts unicode words and ignores punctuation-only tokens", () => {
    const p = extractPage(
      { url: "https://example.com/", status: 200, redirectChain: [], contentType: null, xRobotsTag: "noindex", html: "<body><p>日本語 café — | 42 ... ok</p></body>", truncated: true },
      "https://example.com",
    );
    expect(p.wordCount).toBe(4);
    expect(p.xRobotsTag).toBe("noindex");
    expect(p.truncated).toBe(true);
  });

  it("textSample keeps exactly the first 1,500 words and excludes non-content tags", () => {
    const words = Array.from({ length: 2000 }, (_, i) => `W${i}`).join(" ");
    const p = extractPage(
      {
        url: "https://example.com/",
        status: 200,
        redirectChain: [],
        contentType: null,
        xRobotsTag: null,
        html: `<body><nav>navleak</nav><script>scriptleak</script><p>${words}</p><footer>footerleak</footer></body>`,
        truncated: false,
      },
      "https://example.com",
    );
    expect(p.wordCount).toBe(2000);
    expect(p.textSample.split(" ")).toHaveLength(1500);
    expect(p.textSample.startsWith("W0 W1")).toBe(true);
    expect(p.textSample.endsWith("W1499")).toBe(true);
    expect(p.textSample).not.toMatch(/leak/);
  });

  it("textSample is capped at 10,000 characters for a CJK page with no spaces", () => {
    const html = `<html><body><p>${"日本語".repeat(70_000)}</p></body></html>`;
    const p = extractPage({ url: "https://example.com/", status: 200, redirectChain: [], contentType: "text/html", xRobotsTag: null, html, truncated: false }, "https://example.com");
    expect(p.textSample.length).toBeLessThanOrEqual(10_000);
    expect(p.textSample.length).toBeGreaterThan(9_000);
  });

  it("textSample is capped at 10,000 characters for giant words", () => {
    const html = `<html><body><p>${Array.from({ length: 20 }, () => "x".repeat(50_000)).join(" ")}</p></body></html>`;
    const p = extractPage({ url: "https://example.com/", status: 200, redirectChain: [], contentType: "text/html", xRobotsTag: null, html, truncated: false }, "https://example.com");
    expect(p.textSample.length).toBeLessThanOrEqual(10_000);
  });
});
