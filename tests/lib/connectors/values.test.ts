import { describe, expect, it } from "vitest";
import { normalizeValue, robotsHides } from "@/lib/connectors/values";

describe("robotsHides", () => {
  it("only a whole noindex or none directive hides a page", () => {
    for (const v of ["noindex", "NOINDEX, follow", "none", "index,none", "googlebot: noindex", "max-image-preview:large, noindex"]) expect(robotsHides(v)).toBe(true);
    for (const v of [null, undefined, "", "index, follow", "max-image-preview:none", "max-snippet:-1, max-image-preview:none, max-video-preview:-1", "nofollow", "noarchive", "unavailable_after: none"]) {
      expect(robotsHides(v)).toBe(false);
    }
  });
});

describe("normalizeValue", () => {
  it("passes null through and treats blank as null", () => {
    expect(normalizeValue("seo_title", null)).toBeNull();
    expect(normalizeValue("meta_description", "   ")).toBeNull();
  });

  it("trims and collapses whitespace in plain text", () => {
    expect(normalizeValue("seo_title", "  Best   coffee \n grinders ")).toBe("Best coffee grinders");
  });

  it("is order- and case-insensitive for post_terms", () => {
    const a = normalizeValue("post_terms", JSON.stringify({ categories: ["Coffee", "Brewing"], tags: ["b", "A"] }));
    const b = normalizeValue("post_terms", JSON.stringify({ tags: ["a", " B "], categories: ["brewing", "coffee"] }));
    expect(a).toBe(b);
    expect(normalizeValue("post_terms", '["Zed","alpha"]')).toBe('["alpha","zed"]');
  });

  it("re-stringifies JSON-LD with sorted keys", () => {
    const a = normalizeValue("schema_jsonld", '{"@type":"Article","@context":"https://schema.org","b":{"y":1,"x":2}}');
    const b = normalizeValue("schema_jsonld", '{ "@context": "https://schema.org", "b": {"x":2,"y":1}, "@type": "Article" }');
    expect(a).toBe(b);
    expect(a).toBe('{"@context":"https://schema.org","@type":"Article","b":{"x":2,"y":1}}');
  });

  it("normalizes robots.txt and llms.txt line endings and trailing whitespace", () => {
    expect(normalizeValue("robots_txt", "User-agent: *  \r\nAllow: /\r\n\r\n")).toBe(
      "User-agent: *\nAllow: /",
    );
    expect(normalizeValue("llms_txt", "# Site\r\n> About \n")).toBe("# Site\n> About");
  });

  it("maps noindex to index|noindex", () => {
    expect(normalizeValue("noindex", "noindex, follow")).toBe("noindex");
    expect(normalizeValue("noindex", "INDEX,FOLLOW")).toBe("index");
    expect(normalizeValue("noindex", "true")).toBe("noindex");
    expect(normalizeValue("noindex", "false")).toBe("index");
  });

  it("compares HTML ignoring block comments, classes and whitespace between tags", () => {
    const raw = '<!-- wp:paragraph -->\n<p class="x">Hi <strong>there</strong></p>\n<!-- /wp:paragraph -->\n\n<!-- wp:list -->\n<ul><li>One</li></ul>\n<!-- /wp:list -->';
    expect(normalizeValue("content_edit", raw)).toBe(
      normalizeValue("content_edit", "<p>Hi <strong>there</strong></p><ul><li>One</li></ul>"),
    );
    expect(normalizeValue("faq_section", "<p>a</p>")).not.toBe(normalizeValue("faq_section", "<p>b</p>"));
  });
});
