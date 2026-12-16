import { describe, expect, it } from "vitest";
import {
  CHANGE_TYPES,
  isApplyMode,
  NEVER_AUTO,
  SITE_WIDE,
  siteTarget,
  targetKey,
} from "@/lib/queue/types";

describe("CHANGE_TYPES", () => {
  it("lists the 19 types in order", () => {
    expect(CHANGE_TYPES).toEqual([
      "seo_title",
      "meta_description",
      "image_alt",
      "broken_link_fix",
      "canonical",
      "content_edit",
      "faq_section",
      "summary_block",
      "internal_link",
      "excerpt",
      "post_terms",
      "slug_change",
      "redirect",
      "noindex",
      "schema_jsonld",
      "robots_txt",
      "llms_txt",
      "site_tagline",
      "seo_template",
    ]);
  });

  it("marks the never-automatic and site-wide types", () => {
    expect(NEVER_AUTO).toEqual(["noindex", "slug_change", "robots_txt", "seo_template"]);
    expect(SITE_WIDE).toEqual(["robots_txt", "llms_txt", "site_tagline", "seo_template"]);
  });
});

describe("targetKey (expanded selectors)", () => {
  it("appends anchor and link target", () => {
    expect(
      targetKey({
        url: "u",
        objectType: "post",
        objectId: 4,
        anchorText: "cold brew",
        linkTo: "https://x.com/cold-brew/",
      }),
    ).toBe("post:4|anchor:cold brew>https://x.com/cold-brew/");
  });

  it("appends the redirect source path", () => {
    expect(
      targetKey({ url: "https://x.com/", objectType: null, objectId: null, fromPath: "/old" }),
    ).toBe("url:https://x.com/|from:/old");
  });

  it("keys site-wide targets by type, plus the template selector", () => {
    const t = siteTarget("https://x.com/some/page");
    expect(t).toEqual({ url: "https://x.com/", objectType: "site", objectId: null });
    expect(targetKey(t, "robots_txt")).toBe("site:robots_txt");
    expect(targetKey({ ...t, templateKey: "post" }, "seo_template")).toBe(
      "site:seo_template|tpl:post",
    );
  });

  it("keeps the Task 1 keys unchanged", () => {
    expect(
      targetKey({ url: "u", objectType: "page", objectId: 3, linkHref: "/b", sectionHeading: "H" }),
    ).toBe("page:3|link:/b|sec:H");
  });
});

describe("shopify targets and modes", () => {
  it("keys product and article targets", () => {
    expect(targetKey({ url: "u", objectType: "product", objectId: 812, imageSrc: "/a.jpg" })).toBe("product:812|img:/a.jpg");
    expect(targetKey({ url: "u", objectType: "article", objectId: 77 })).toBe("article:77");
  });

  it("only wordpress and shopify are apply modes", () => {
    expect(isApplyMode("manual")).toBe(false);
    expect(isApplyMode("shopify")).toBe(true);
    expect(isApplyMode("wordpress")).toBe(true);
  });
});
