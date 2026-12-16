export const CHANGE_TYPES = [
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
] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];

/** What each change type is called in the product. */
export const CHANGE_TYPE_LABEL: Record<ChangeType, string> = {
  seo_title: "SEO title",
  meta_description: "Meta description",
  image_alt: "Image alt text",
  broken_link_fix: "Broken link",
  canonical: "Canonical URL",
  content_edit: "Section rewrite",
  faq_section: "FAQ section",
  summary_block: "Summary block",
  internal_link: "Internal link",
  excerpt: "Excerpt",
  post_terms: "Categories and tags",
  slug_change: "URL change",
  redirect: "Redirect",
  noindex: "Search visibility",
  schema_jsonld: "Structured data",
  robots_txt: "robots.txt",
  llms_txt: "llms.txt",
  site_tagline: "Site tagline",
  seo_template: "Title template",
};

/** Types that are never applied automatically, whatever the owner's auto switches say. */
export const NEVER_AUTO: ChangeType[] = ["noindex", "slug_change", "robots_txt", "seo_template"];

/** Types that change the whole site rather than one page. */
export const SITE_WIDE: ChangeType[] = ["robots_txt", "llms_txt", "site_tagline", "seo_template"];

export const CHANGE_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "applied",
  "failed",
  "stale",
  "rolled_back",
] as const;
export type ChangeStatus = (typeof CHANGE_STATUSES)[number];

/** How an item is applied: by the WordPress or Shopify connector, or by the owner by hand. */
export type ItemMode = "wordpress" | "shopify" | "manual";
export const APPLY_MODES = ["wordpress", "shopify"] as const;
export type ApplyMode = (typeof APPLY_MODES)[number];
export function isApplyMode(mode: ItemMode): mode is ApplyMode {
  return (APPLY_MODES as readonly string[]).includes(mode);
}

export interface ChangeTarget {
  url: string;
  objectType: "post" | "page" | "site" | "product" | "collection" | "article" | null;
  objectId: number | null;
  imageSrc?: string;
  linkHref?: string;
  sectionHeading?: string;
  /** `internal_link`: the phrase to link. `broken_link_fix`: the link's text (lets a read recognise the fixed form). */
  anchorText?: string;
  /** `internal_link`: the URL the phrase should link to. */
  linkTo?: string;
  /** `redirect`: the path being redirected. */
  fromPath?: string;
  /** `seo_template`: which template. */
  templateKey?: "post" | "page";
}

/** A target for a site-wide change: the site's root URL. */
export function siteTarget(siteUrl: string): ChangeTarget {
  return { url: `${new URL(siteUrl).origin}/`, objectType: "site", objectId: null };
}

/**
 * Stable identity of what a change touches; used to dedupe pending proposals.
 * Site-wide targets key as `site:${type}` (pass the type); page targets ignore it.
 */
export function targetKey(t: ChangeTarget, type?: ChangeType): string {
  let key =
    t.objectType === "site"
      ? `site:${type ?? ""}`
      : `${t.objectType ?? "url"}:${t.objectId ?? t.url}`;
  if (t.imageSrc) key += `|img:${t.imageSrc}`;
  if (t.linkHref) key += `|link:${t.linkHref}`;
  if (t.sectionHeading) key += `|sec:${t.sectionHeading}`;
  if (t.anchorText || t.linkTo) key += `|anchor:${t.anchorText ?? ""}>${t.linkTo ?? ""}`;
  if (t.fromPath) key += `|from:${t.fromPath}`;
  if (t.templateKey) key += `|tpl:${t.templateKey}`;
  return key;
}
