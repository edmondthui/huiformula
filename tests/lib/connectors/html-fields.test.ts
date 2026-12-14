import { describe, expect, it } from "vitest";
import { linkedForm, readFieldFromHtml, readHtmlField } from "@/lib/connectors/html-fields";
import type { ChangeTarget } from "@/lib/queue/types";

const URL_ = "https://example.com/blog/cold-brew/";
const t = (extra: Partial<ChangeTarget> = {}): ChangeTarget => ({
  url: URL_,
  objectType: null,
  objectId: null,
  ...extra,
});

const PAGE = `<!doctype html><html><head>
<title>  Cold   brew guide | Example </title>
<meta name="description" content=" How to make cold brew. ">
<meta name="robots" content="noindex, follow">
<link rel="canonical" href="/blog/cold-brew/">
<script type="application/ld+json">{"@type":"WebSite"}</script>
<script type="application/ld+json" data-hui="1">{"@context":"https://schema.org","@type":"Article"}</script>
</head><body>
<nav><a href="/">Home</a></nav>
<article>
<!-- hui:summary -->
<p>In short: steep coarse coffee cold.</p>
<!-- /hui:summary -->
<p>Intro about <a href="/broken/">an old page</a> and the French press method.</p>
<img src="/img/jar.jpg" alt="A jar">
<img data-src="/img/lazy.jpg" src="data:image/gif;base64,R0lGOD" alt="Lazy">
<img src="/img/noalt.jpg">
<h2 class="wp-block-heading" id="how">How to brew</h2>
<p>Use coarse grounds.</p>
<h3>Ratio</h3><p>1:8</p>
<h2>Storage</h2><p>Cold.</p>
<p>See <a href="https://example.com/grinders/">grinder guide</a>.</p>
<!-- hui:faq -->
<h2>FAQ</h2><p>Yes.</p>
<!-- /hui:faq -->
</article></body></html>`;

describe("readFieldFromHtml", () => {
  it("reads head fields", () => {
    expect(readFieldFromHtml("seo_title", t(), PAGE)).toBe("Cold brew guide | Example");
    expect(readFieldFromHtml("meta_description", t(), PAGE)).toBe("How to make cold brew.");
    expect(readFieldFromHtml("canonical", t(), PAGE)).toBe("https://example.com/blog/cold-brew/");
    expect(readFieldFromHtml("noindex", t(), PAGE)).toBe("noindex");
    expect(readFieldFromHtml("noindex", t(), "<p>x</p>")).toBe("index");
    expect(readFieldFromHtml("schema_jsonld", t(), PAGE)).toBe(
      '{"@context":"https://schema.org","@type":"Article"}',
    );
    expect(readFieldFromHtml("meta_description", t(), "<title>x</title>")).toBeNull();
  });

  it("reads image alt by resolved src, including lazy-loaded data-src", () => {
    expect(readFieldFromHtml("image_alt", t({ imageSrc: "https://example.com/img/jar.jpg" }), PAGE)).toBe("A jar");
    expect(readFieldFromHtml("image_alt", t({ imageSrc: "https://example.com/img/lazy.jpg" }), PAGE)).toBe("Lazy");
    expect(readHtmlField("image_alt", t({ imageSrc: "https://example.com/img/noalt.jpg" }), PAGE)).toEqual({
      ok: true,
      value: null,
    });
    expect(readHtmlField("image_alt", t({ imageSrc: "https://example.com/img/gone.jpg" }), PAGE).ok).toBe(false);
  });

  it("reads a broken link as its current form, or the anchor text once unlinked", () => {
    const target = t({ linkHref: "https://example.com/broken/", anchorText: "an old page" });
    expect(readFieldFromHtml("broken_link_fix", target, PAGE)).toBe(
      linkedForm("an old page", "https://example.com/broken/"),
    );
    const fixed = PAGE.replace('<a href="/broken/">an old page</a>', "an old page");
    expect(readFieldFromHtml("broken_link_fix", target, fixed)).toBe("an old page");
    expect(readHtmlField("broken_link_fix", t({ linkHref: "https://example.com/broken/" }), fixed).ok).toBe(false);
  });

  it("M4: a removed link is only 'fixed' when its text appears once in the body, chrome ignored", () => {
    const target = t({ linkHref: "https://example.com/broken/", anchorText: "Shop" });
    const page = (body: string) =>
      `<html><body><nav><a href="/shop/">Shop</a> Shop</nav><header>Shop</header>${body}<aside>Shop</aside><footer>Shop</footer></body></html>`;
    expect(readHtmlField("broken_link_fix", target, page("<main><p>Nothing here.</p></main>")).ok).toBe(false);
    expect(readFieldFromHtml("broken_link_fix", target, page("<main><p>Visit the Shop today.</p></main>"))).toBe("Shop");
    expect(readHtmlField("broken_link_fix", target, page("<main><p>Shop and Shop.</p></main>")).ok).toBe(false);
  });

  it("reads a section by heading text", () => {
    const s = readFieldFromHtml("content_edit", t({ sectionHeading: "How to brew" }), PAGE);
    expect(s).toBe("<p>Use coarse grounds.</p>\n<h3>Ratio</h3><p>1:8</p>");
    expect(readHtmlField("content_edit", t({ sectionHeading: "Missing" }), PAGE).ok).toBe(false);
  });

  it("reads the HUI-marked blocks or null", () => {
    expect(readFieldFromHtml("faq_section", t(), PAGE)).toBe("<h2>FAQ</h2><p>Yes.</p>");
    expect(readFieldFromHtml("summary_block", t(), PAGE)).toBe("<p>In short: steep coarse coffee cold.</p>");
    expect(readHtmlField("faq_section", t(), "<p>x</p>")).toEqual({ ok: true, value: null });
  });

  it("reads internal links as proposed form, current form or not-ok", () => {
    const linked = t({ anchorText: "grinder guide", linkTo: "https://example.com/grinders/" });
    expect(readFieldFromHtml("internal_link", linked, PAGE)).toBe(
      linkedForm("grinder guide", "https://example.com/grinders/"),
    );
    const unlinked = t({ anchorText: "French press", linkTo: "https://example.com/french-press/" });
    expect(readFieldFromHtml("internal_link", unlinked, PAGE)).toBe("French press");
    const missing = t({ anchorText: "AeroPress", linkTo: "https://example.com/aeropress/" });
    expect(readHtmlField("internal_link", missing, PAGE).ok).toBe(false);
  });

  it("reads robots.txt and llms.txt from extra", () => {
    expect(readFieldFromHtml("robots_txt", t(), "", { robotsTxt: "User-agent: *" })).toBe("User-agent: *");
    expect(readHtmlField("llms_txt", t(), "", { llmsTxt: null })).toEqual({ ok: true, value: null });
    expect(readHtmlField("llms_txt", t(), "").ok).toBe(false);
  });

  it("says types not visible on the page can't be read", () => {
    for (const type of ["excerpt", "post_terms", "slug_change", "redirect", "site_tagline", "seo_template"] as const) {
      const r = readHtmlField(type, t(), PAGE);
      expect(r.ok).toBe(false);
      expect(readFieldFromHtml(type, t(), PAGE)).toBeNull();
    }
  });
});
