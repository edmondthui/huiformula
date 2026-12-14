import { describe, expect, it } from "vitest";
import {
  sanitizeJsonLd,
  sanitizeLlmsTxt,
  sanitizePlainText,
  sanitizeRobotsTxt,
  sanitizeSectionHtml,
  sanitizeSlug,
} from "@/lib/connectors/sanitize";

describe("sanitizePlainText", () => {
  it("strips tags, script content and newlines", () => {
    expect(sanitizePlainText("Best <b>coffee</b>\n grinders<script>x()</script>", 60)).toBe(
      "Best coffee grinders",
    );
  });
  it("returns null when empty or over length", () => {
    expect(sanitizePlainText("  <i></i> ", 60)).toBeNull();
    expect(sanitizePlainText("a".repeat(61), 60)).toBeNull();
    expect(sanitizePlainText("a".repeat(60), 60)).toBe("a".repeat(60));
  });
  it("drops angle brackets left after decoding entities", () => {
    expect(sanitizePlainText("Tom &amp; &lt;script&gt;", 60)).toBe("Tom & script");
  });
});

describe("sanitizeSectionHtml", () => {
  it("keeps only the allowlist", () => {
    expect(sanitizeSectionHtml('<p onclick="x">Hi<script>a</script></p><img src=x>')).toBe("<p>Hi</p>");
  });
  it("treats /\\host and //host as unsafe, not paths (review M1)", () => {
    expect(sanitizeSectionHtml('<p><a href="/\\evil.com">a</a><a href="//evil.com">b</a></p>')).toBe("<p>ab</p>");
  });
  it("keeps safe links and unwraps unsafe ones", () => {
    expect(
      sanitizeSectionHtml(
        '<p><a href="https://a.com/x" target="_blank">A</a> <a href="/b">B</a> <a href="javascript:alert(1)">C</a> <a href="//evil.com">D</a></p>',
      ),
    ).toBe('<p><a href="https://a.com/x">A</a> <a href="/b">B</a> C D</p>');
  });
  it("unwraps unknown wrappers but keeps lists and headings", () => {
    expect(sanitizeSectionHtml("<div><h2>T</h2><ul><li><em>x</em></li></ul><h4>z</h4></div>")).toBe(
      "<h2>T</h2><ul><li><em>x</em></li></ul>z",
    );
  });
  it("escapes text", () => {
    expect(sanitizeSectionHtml("<p>a &lt;b&gt; &amp; c</p>")).toBe("<p>a &lt;b&gt; &amp; c</p>");
  });
});

describe("sanitizeSlug", () => {
  it("lowercases and hyphenates", () => {
    expect(sanitizeSlug("  Best Café Grinders 2024! ")).toBe("best-cafe-grinders-2024");
  });
  it("rejects too short, too long and numeric-only", () => {
    expect(sanitizeSlug("ab")).toBeNull();
    expect(sanitizeSlug("a".repeat(76))).toBeNull();
    expect(sanitizeSlug("12345")).toBeNull();
    expect(sanitizeSlug("a".repeat(75))).toBe("a".repeat(75));
  });
});

describe("sanitizeJsonLd", () => {
  const ok = { "@context": "https://schema.org", "@type": "Article", headline: "Hi" };
  it("accepts an allowed type and re-stringifies", () => {
    expect(sanitizeJsonLd(JSON.stringify(ok, null, 2))).toBe(JSON.stringify(ok));
  });
  it("rejects bad JSON, wrong context and disallowed types", () => {
    expect(sanitizeJsonLd("{not json")).toBeNull();
    expect(sanitizeJsonLd('{"@type":"Recipe"}')).toBeNull();
    expect(sanitizeJsonLd('{"@context":"https://schema.org","@type":"Recipe"}')).toBeNull();
    expect(sanitizeJsonLd('{"@context":"https://evil.org","@type":"Article"}')).toBeNull();
    expect(sanitizeJsonLd("[]")).toBeNull();
  });
  it("rejects any string containing <", () => {
    expect(sanitizeJsonLd(JSON.stringify({ ...ok, headline: "</script><script>x()" }))).toBeNull();
    expect(sanitizeJsonLd(JSON.stringify({ ...ok, author: { name: ["a<b"] } }))).toBeNull();
  });
});

describe("sanitizeRobotsTxt", () => {
  it("keeps only known directives, comments and blank lines", () => {
    expect(
      sanitizeRobotsTxt("# hi\r\nUser-agent: *\n<html>\nDisallow: /wp-admin/\nHost: x\n\nSitemap: https://x.com/s.xml\nCrawl-delay: 2"),
    ).toBe("# hi\nUser-agent: *\nDisallow: /wp-admin/\n\nSitemap: https://x.com/s.xml\nCrawl-delay: 2");
  });
  it("rejects over-long or empty results", () => {
    expect(sanitizeRobotsTxt("<html>")).toBeNull();
    expect(sanitizeRobotsTxt(`User-agent: *\n${"Disallow: /a\n".repeat(500)}`)).toBeNull();
  });
});

describe("sanitizeLlmsTxt", () => {
  it("keeps Markdown and autolinks, normalizing line endings", () => {
    expect(sanitizeLlmsTxt("# Site\r\n> About us  \n- <https://x.com/a> and <http://y.com>\n1 < 2")).toBe(
      "# Site\n> About us\n- <https://x.com/a> and <http://y.com>\n1 < 2",
    );
  });
  it("rejects any HTML-like markup, including strip-bypass tricks (review I1)", () => {
    for (const bad of [
      "> About <b>us</b>",
      "<<b>script>alert(1)<</b>/script>",
      "<x:y onmouseover=alert(1)>",
      "text <img src=x onerror=alert(1)",
      "<!-- hi -->",
      "<?php x ?>",
      "</p>",
      "<https://x.com onclick=y>",
    ]) {
      expect(sanitizeLlmsTxt(bad)).toBeNull();
    }
  });
  it("rejects over-long or empty text", () => {
    expect(sanitizeLlmsTxt("x".repeat(20_001))).toBeNull();
    expect(sanitizeLlmsTxt(" <p></p> ")).toBeNull();
  });
});
