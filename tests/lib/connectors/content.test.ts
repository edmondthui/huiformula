import { describe, expect, it } from "vitest";
import {
  getImageAlt,
  getLink,
  getMarkedBlock,
  getSection,
  linkPhrase,
  replaceSection,
  removeImageAlt,
  setImageAlt,
  setMarkedBlock,
  unlinkPhrase,
  unwrapLink,
} from "@/lib/connectors/content";

const BASE = "https://example.com/blog/post/";

// Realistic Gutenberg raw content: block comments with JSON attrs, CRLF in one place,
// entities, an emoji (surrogate pair) and a nested group block.
const GUTENBERG = [
  "<!-- wp:paragraph -->",
  '<p>Welcome to our guide on <strong>cold brew</strong> &amp; more ☕️😀. Read <a href="/old-page/" rel="noopener">the old guide</a> first.</p>',
  "<!-- /wp:paragraph -->",
  "",
  '<!-- wp:image {"id":12,"sizeSlug":"large"} -->',
  '<figure class="wp-block-image size-large"><img src="https://example.com/wp-content/uploads/a.jpg" alt="" class="wp-image-12"/></figure>',
  "<!-- /wp:image -->",
  "",
  "<!-- wp:heading -->",
  '<h2 class="wp-block-heading">How to brew</h2>',
  "<!-- /wp:heading -->",
  "",
  "<!-- wp:paragraph -->",
  "<p>Use coarse grounds and a French press.</p>\r",
  "<!-- /wp:paragraph -->",
  "",
  '<!-- wp:heading {"level":3} -->',
  '<h3 class="wp-block-heading">Ratio</h3>',
  "<!-- /wp:heading -->",
  "",
  "<!-- wp:paragraph -->",
  "<p>One to eight.</p>",
  "<!-- /wp:paragraph -->",
  "",
  "<!-- wp:heading -->",
  '<h2 class="wp-block-heading">Storage</h2>',
  "<!-- /wp:heading -->",
  "",
  '<!-- wp:group {"layout":{"type":"constrained"}} -->',
  '<div class="wp-block-group"><!-- wp:paragraph -->',
  "<p>Keep it cold.</p>",
  "<!-- /wp:paragraph --></div>",
  "<!-- /wp:group -->",
].join("\n");

const CLASSIC = '<p>Intro text.</p>\n<h2>Steps</h2>\n<p>Do this.</p>\n<h2>End</h2>\n<p>Bye.</p>';

/** Asserts `after` equals `before` except for one contiguous replaced span. */
function diffSpan(before: string, after: string) {
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  let endB = before.length;
  let endA = after.length;
  while (endB > start && endA > start && before[endB - 1] === after[endA - 1]) {
    endB--;
    endA--;
  }
  return { removed: before.slice(start, endB), added: after.slice(start, endA) };
}

describe("image alt", () => {
  it("reads and sets alt by absolute src, splicing only the attribute", () => {
    const src = "https://example.com/wp-content/uploads/a.jpg";
    expect(getImageAlt(GUTENBERG, src)).toEqual({ alt: "" });
    const out = setImageAlt(GUTENBERG, src, 'A "jar" of cold brew & ice');
    expect(out).not.toBeNull();
    expect(diffSpan(GUTENBERG, out!)).toEqual({
      removed: "",
      added: "A &quot;jar&quot; of cold brew &amp; ice",
    });
    expect(getImageAlt(out!, src)).toEqual({ alt: 'A "jar" of cold brew & ice' });
  });

  it("matches relative src against a resolved src when given a base URL", () => {
    const html = '<p>x</p><img src="/wp-content/uploads/b.png">';
    const src = "https://example.com/wp-content/uploads/b.png";
    expect(getImageAlt(html, src)).toBeNull();
    expect(getImageAlt(html, src, BASE)).toEqual({ alt: null });
    expect(setImageAlt(html, src, "Bee", BASE)).toBe(
      '<p>x</p><img alt="Bee" src="/wp-content/uploads/b.png">',
    );
  });

  it("removeImageAlt takes the attribute away (not alt=\"\"), wherever it sits, and leaves the rest as written", () => {
    expect(removeImageAlt('<p>x</p><img src="/a.jpg" alt="Old alt" width="3">', "/a.jpg")).toBe('<p>x</p><img src="/a.jpg" width="3">');
    expect(removeImageAlt('<img alt="Old" src="/a.jpg"/>', "/a.jpg")).toBe('<img src="/a.jpg"/>');
    expect(removeImageAlt("<img src='/a.jpg'\n  alt=''>", "/a.jpg")).toBe("<img src='/a.jpg'>");
    expect(removeImageAlt('<img src="/a.jpg">', "/a.jpg")).toBe('<img src="/a.jpg">');
    expect(getImageAlt(removeImageAlt('<img src="/a.jpg" alt="x">', "/a.jpg")!, "/a.jpg")).toEqual({ alt: null });
    expect(removeImageAlt('<img src="/a.jpg" alt="1"><img src="/a.jpg" alt="2">', "/a.jpg")).toBeNull();
    expect(removeImageAlt('<img src="/a.jpg" alt="1">', "/nope.jpg")).toBeNull();
  });

  it("refuses two identical srcs and missing images", () => {
    const html = '<img src="/a.jpg" alt="1"><p>t</p><img src="/a.jpg" alt="2">';
    expect(setImageAlt(html, "/a.jpg", "x")).toBeNull();
    expect(getImageAlt(html, "/a.jpg")).toBeNull();
    expect(setImageAlt(html, "/nope.jpg", "x")).toBeNull();
  });

  it("ignores src text that only appears inside comments or attributes of other tags", () => {
    const html = '<!-- <img src="/a.jpg"> --><p data-x=\'<img src="/a.jpg">\'>t</p><img src="/a.jpg">';
    expect(setImageAlt(html, "/a.jpg", "ok")).toBe(
      '<!-- <img src="/a.jpg"> --><p data-x=\'<img src="/a.jpg">\'>t</p><img alt="ok" src="/a.jpg">',
    );
  });
});

describe("links", () => {
  it("reads a link and unwraps it keeping every other byte identical", () => {
    expect(getLink(GUTENBERG, "/old-page/")).toEqual({
      html: '<a href="/old-page/" rel="noopener">the old guide</a>',
      text: "the old guide",
    });
    const out = unwrapLink(GUTENBERG, "https://example.com/old-page/", BASE);
    expect(out).toBe(
      GUTENBERG.replace('<a href="/old-page/" rel="noopener">the old guide</a>', "the old guide"),
    );
  });

  it("refuses ambiguous or implicitly closed links", () => {
    expect(unwrapLink('<a href="/x">a</a> <a href="/x">b</a>', "/x")).toBeNull();
    expect(unwrapLink('<p><a href="/x">open', "/x")).toBeNull();
    expect(getLink("<p>none</p>", "/x")).toBeNull();
  });
});

describe("sections", () => {
  it("reads a top-level section up to the next same-or-higher heading", () => {
    const s = getSection(GUTENBERG, "How to brew");
    expect(s).toContain("<p>Use coarse grounds and a French press.</p>");
    expect(s).toContain("<h3 class=\"wp-block-heading\">Ratio</h3>");
    expect(s).toContain("<p>One to eight.</p>");
    expect(s).not.toContain("Storage");
    expect(s!.startsWith("<!-- wp:paragraph -->")).toBe(true);
    expect(s!.endsWith("<!-- /wp:paragraph -->")).toBe(true);
  });

  it("replaces a section, wrapping blocks and leaving the rest byte-identical", () => {
    const out = replaceSection(GUTENBERG, "How to brew", "<p>New text.</p><ul><li>One</li></ul><ol><li>A</li></ol>");
    expect(out).not.toBeNull();
    const before = GUTENBERG.split("<!-- wp:heading -->\n<h2 class=\"wp-block-heading\">How to brew</h2>")[0];
    expect(out!.startsWith(before)).toBe(true);
    const tail = GUTENBERG.slice(GUTENBERG.indexOf("<!-- wp:heading -->\n<h2 class=\"wp-block-heading\">Storage"));
    expect(out!.endsWith(tail)).toBe(true);
    expect(out).toContain(
      [
        "<!-- wp:paragraph -->\n<p>New text.</p>\n<!-- /wp:paragraph -->",
        "<!-- wp:list -->\n<ul><li>One</li></ul>\n<!-- /wp:list -->",
        '<!-- wp:list {"ordered":true} -->\n<ol><li>A</li></ol>\n<!-- /wp:list -->',
      ].join("\n\n"),
    );
    expect(out).not.toContain("French press");
  });

  it("works on classic content without block comments", () => {
    expect(getSection(CLASSIC, "Steps")).toBe("<p>Do this.</p>");
    expect(replaceSection(CLASSIC, "Steps", "<p>Do that.</p>")).toBe(
      CLASSIC.replace("<p>Do this.</p>", "<p>Do that.</p>"),
    );
  });

  it("refuses missing, duplicated or nested headings and same-level headings in the new html", () => {
    expect(getSection(CLASSIC, "Nope")).toBeNull();
    expect(getSection(`${CLASSIC}<h2>Steps</h2>`, "Steps")).toBeNull();
    expect(getSection('<div><h2>In</h2><p>x</p></div>', "In")).toBeNull();
    expect(replaceSection(CLASSIC, "Steps", "<h2>Other</h2><p>x</p>")).toBeNull();
  });

  it("stops before a HUI block", () => {
    const html = setMarkedBlock(CLASSIC, "faq", "<h3>Q?</h3><p>A.</p>")!;
    expect(getSection(html, "End")).toBe("<p>Bye.</p>");
  });
});

describe("marked blocks", () => {
  it("appends a FAQ at the end in block form and removes it exactly", () => {
    expect(getMarkedBlock(GUTENBERG, "faq")).toBeNull();
    const out = setMarkedBlock(GUTENBERG, "faq", "<h2>FAQ</h2><p>Yes.</p>")!;
    expect(out.startsWith(GUTENBERG)).toBe(true);
    expect(out.slice(GUTENBERG.length)).toBe(
      "\n\n<!-- hui:faq -->\n<!-- wp:heading -->\n<h2>FAQ</h2>\n<!-- /wp:heading -->\n\n<!-- wp:paragraph -->\n<p>Yes.</p>\n<!-- /wp:paragraph -->\n<!-- /hui:faq -->",
    );
    expect(getMarkedBlock(out, "faq")).toContain("<p>Yes.</p>");
    expect(setMarkedBlock(out, "faq", null)).toBe(GUTENBERG);
  });

  it("inserts a summary before the first heading or paragraph (before its block comment)", () => {
    const out = setMarkedBlock(GUTENBERG, "summary", "<p>Short version.</p>")!;
    expect(out).toBe(
      "<!-- hui:summary -->\n<!-- wp:paragraph -->\n<p>Short version.</p>\n<!-- /wp:paragraph -->\n<!-- /hui:summary -->\n\n" +
        GUTENBERG,
    );
    expect(setMarkedBlock(out, "summary", null)).toBe(GUTENBERG);
    const classic = setMarkedBlock('<img src="/a.jpg">\n<p>Hi</p>', "summary", "<p>S</p>")!;
    expect(classic).toBe('<img src="/a.jpg">\n<!-- hui:summary -->\n<p>S</p>\n<!-- /hui:summary -->\n\n<p>Hi</p>');
  });

  it("replaces only the inside of an existing block", () => {
    const one = setMarkedBlock(CLASSIC, "faq", "<p>A</p>")!;
    const two = setMarkedBlock(one, "faq", "<p>B</p>")!;
    expect(two).toBe(one.replace("<p>A</p>", "<p>B</p>"));
    expect(getMarkedBlock(two, "faq")).toBe("<p>B</p>");
  });

  it("refuses duplicated or broken markers", () => {
    const dup = `${CLASSIC}<!-- hui:faq --><p>a</p><!-- /hui:faq --><!-- hui:faq --><p>b</p><!-- /hui:faq -->`;
    expect(setMarkedBlock(dup, "faq", "<p>x</p>")).toBeNull();
    expect(setMarkedBlock(`${CLASSIC}<!-- hui:faq --><p>a</p>`, "faq", null)).toBeNull();
    expect(getMarkedBlock(dup, "faq")).toBeNull();
  });

  it("removing a block that is absent is a no-op refusal", () => {
    expect(setMarkedBlock(CLASSIC, "faq", null)).toBeNull();
  });
});

describe("linkPhrase / unlinkPhrase", () => {
  it("links a phrase that occurs exactly once in eligible text", () => {
    const out = linkPhrase(GUTENBERG, "French press", "https://example.com/french-press/");
    expect(out).toBe(
      GUTENBERG.replace(
        "a French press.",
        'a <a href="https://example.com/french-press/">French press</a>.',
      ),
    );
    expect(unlinkPhrase(out!, "French press", "https://example.com/french-press/")).toBe(GUTENBERG);
  });

  it("refuses a phrase that appears twice", () => {
    expect(linkPhrase("<p>coffee and coffee</p>", "coffee", "/c")).toBeNull();
    expect(linkPhrase("<p>coffee</p><p>more coffee</p>", "coffee", "/c")).toBeNull();
  });

  it("refuses a phrase already inside a link, a heading or a HUI block", () => {
    expect(linkPhrase(GUTENBERG, "the old guide", "/x")).toBeNull();
    expect(linkPhrase(GUTENBERG, "Storage", "/x")).toBeNull();
    const withFaq = setMarkedBlock(CLASSIC, "faq", "<p>Brew tips here.</p>")!;
    expect(linkPhrase(withFaq, "Brew tips", "/x")).toBeNull();
  });

  it("matches whole words only and handles entities", () => {
    expect(linkPhrase("<p>category cat</p>", "cat", "/c")).toBe('<p>category <a href="/c">cat</a></p>');
    expect(linkPhrase(GUTENBERG, "cold brew", "/c")).toBe(
      GUTENBERG.replace("<strong>cold brew</strong>", '<strong><a href="/c">cold brew</a></strong>'),
    );
    expect(linkPhrase("<p>Tom &amp; Jerry</p>", "Tom & Jerry", "/tj")).toBe(
      '<p><a href="/tj">Tom &amp; Jerry</a></p>',
    );
  });

  it("unlinkPhrase refuses when the link is absent or ambiguous", () => {
    expect(unlinkPhrase("<p>x</p>", "x", "/x")).toBeNull();
    expect(unlinkPhrase('<a href="/x">x</a><a href="/x">x</a>', "x", "/x")).toBeNull();
  });
});

describe("real-world edge cases", () => {
  it("handles upper-case tags and attributes", () => {
    expect(setImageAlt('<P>x</P><IMG SRC="/a.jpg" ALT="old">', "/a.jpg", "new")).toBe(
      '<P>x</P><IMG SRC="/a.jpg" alt="new">',
    );
  });

  it("sanitizes inserted content", () => {
    const out = replaceSection(CLASSIC, "Steps", '<p onclick="x()">Safe<script>bad()</script></p><img src=x onerror=y>');
    expect(out).toBe(CLASSIC.replace("<p>Do this.</p>", "<p>Safe</p>"));
    expect(setMarkedBlock(CLASSIC, "faq", "<script>x</script>")).toBeNull();
  });

  it("links the one occurrence outside a HUI block when the block also has the phrase", () => {
    const html = setMarkedBlock("<p>Try a moka pot today.</p>", "faq", "<p>A moka pot works.</p>")!;
    expect(linkPhrase(html, "moka pot", "/moka")).toBe(
      html.replace("Try a moka pot today.", 'Try a <a href="/moka">moka pot</a> today.'),
    );
  });

  it("respects unicode word boundaries and refuses unsafe hrefs", () => {
    expect(linkPhrase("<p>cafés and café</p>", "café", "/c")).toBe('<p>cafés and <a href="/c">café</a></p>');
    expect(linkPhrase("<p>café</p>", "café", "javascript:alert(1)")).toBeNull();
    expect(linkPhrase("<p>café</p>", "café", "//evil.com")).toBeNull();
  });

  it("unwraps a link inside an implicitly closed paragraph", () => {
    expect(unwrapLink('<p><a href="/x">a</a> b<p>c', "/x")).toBe("<p>a b<p>c");
  });
});

describe("review round 1 regressions", () => {
  it("I2: never links text inside shortcode attributes", () => {
    const html = '<p>[et_pb_button button_text="Cold brew guide" url="/x"]</p>';
    expect(linkPhrase(html, "Cold brew", "/c")).toBeNull();
    expect(linkPhrase('<p>[caption]Cold brew[/caption]</p>', "Cold brew", "/c")).toBeNull();
    expect(linkPhrase('<p>[gallery title="Cold brew"] Cold brew is great.</p>', "Cold brew", "/c")).toBeNull();
    // A phrase outside any brackets is still linkable, even next to a footnote like [1].
    expect(linkPhrase("<p>Cold brew is great [1].</p>", "Cold brew", "/c")).toBe(
      '<p><a href="/c">Cold brew</a> is great [1].</p>',
    );
  });

  it("M1: refuses /\\host and //host hrefs", () => {
    expect(linkPhrase("<p>café</p>", "café", "/\\evil.com")).toBeNull();
    expect(linkPhrase("<p>café</p>", "café", "//evil.com")).toBeNull();
    expect(linkPhrase("<p>café</p>", "café", "/ok")).toBe('<p><a href="/ok">café</a></p>');
  });

  it("M2: never splices inside a character reference", () => {
    expect(linkPhrase("<p>&copy; &#99;opy</p>", "copy", "/c")).toBeNull();
    expect(linkPhrase("<p>&copy; plain copy</p>", "copy", "/c")).toBe('<p>&copy; plain <a href="/c">copy</a></p>');
    expect(linkPhrase("<p>Tom &amp; Jerry</p>", "Tom & Jerry", "/tj")).toBe('<p><a href="/tj">Tom &amp; Jerry</a></p>');
  });
});
