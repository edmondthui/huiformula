import { queryKey } from "./types";

export type PageKind = "article" | "page" | "product" | "collection" | "home" | "other";

/** Kinds a suggestion can improve in place: articles and plain pages. */
export const IMPROVABLE: readonly PageKind[] = ["article", "page"];

/**
 * Postgres regex (used with `~*`): a URL path with one of these segments, or a /yyyy/ dated archive,
 * counts as a blog post or article. Covers WordPress, Shopify (/blogs/<name>/<post>) and GitHub-style sites.
 */
export const BLOG_LIKE_SQL = "/(blog|blogs|news|articles|posts)/|/(19|20)[0-9][0-9]/";
const BLOG_LIKE_RE = new RegExp(BLOG_LIKE_SQL, "i");

export function isBlogLikePath(path: string): boolean {
  return BLOG_LIKE_RE.test(path);
}

const BLOG_SEGMENTS = new Set(["blog", "news", "articles", "posts"]);
const OTHER_SEGMENTS = new Set(["cart", "checkout", "account", "login", "search", "wp-admin", "feed", "tag", "author"]);

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

function segmentsOf(path: string): string[] {
  return path
    .split("/")
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s).toLowerCase();
      } catch {
        return s.toLowerCase();
      }
    });
}

/** Segments after a blog listing name that mean a pagination or taxonomy page, not a post. */
const TAXONOMY_SEGMENTS = new Set(["page", "tag", "tagged", "category", "categories", "author"]);
const YEAR_RE = /^(19|20)\d\d$/;
/**
 * A leading locale segment (Shopify Markets, multilingual WordPress): /fr/, /en-us/, /pt-br/, /zh-hans/.
 * Only real language codes count, with an optional two-letter region or a script, so ordinary
 * slugs such as /on-sale, /go-pro or /us stay pages.
 */
const LOCALE_RE = /^([a-z]{2})(-([a-z]{2}|hans|hant|latn|cyrl))?$/i;
const LANGUAGES = new Set(
  ("en fr de es it pt nl sv da no nb nn fi is pl cs sk hu ro bg el tr ru uk be sr hr bs sl mk sq " +
    "et lv lt ga cy eu ca gl ja ko zh ar he fa ur hi bn ta te mr gu kn ml pa th vi id ms tl sw af zu")
    .split(" "),
);

/** Whether a path segment is a locale prefix (`fr`, `en-ca`, `zh-hans`). */
export function isLocale(segment: string): boolean {
  const m = LOCALE_RE.exec(segment);
  return m !== null && LANGUAGES.has(m[1].toLowerCase());
}

/** Whether `url` sits under the site's base path (always true for a site at its domain root). */
export function isUnderBase(url: string, siteUrl: string): boolean {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return false;
  }
  const segs = segmentsOf(path);
  return segmentsOf(pathOf(siteUrl)).every((b, i) => segs[i] === b);
}

export function pageKind(url: string, siteUrl: string): PageKind {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return "other";
  }
  let segs = segmentsOf(path);
  const base = segmentsOf(pathOf(siteUrl));
  if (base.length > 0) {
    if (!base.every((b, i) => segs[i] === b)) return "other";
    segs = segs.slice(base.length);
  }
  // A locale prefix is the same kind of page as without it; a locale alone is that locale's home.
  if (segs.length > 0 && isLocale(segs[0])) segs = segs.slice(1);
  if (segs.length === 0) return "home";
  const first = segs[0];

  // The first segment decides before any blog-like segment further down (/collections/news/products/x).
  if (first === "collections") return segs[2] === "products" && segs.length > 3 ? "product" : "collection";
  if (first === "category" || first === "product-category") return "collection";
  if (first === "products" || first === "product") return "product";
  if (first === "pages") return "page";
  if (OTHER_SEGMENTS.has(first)) return "other";

  // Blog-like: an article only with a post segment after the listing name (and no pagination/taxonomy).
  const at = segs.findIndex((s) => BLOG_SEGMENTS.has(s) || s === "blogs");
  if (at >= 0) {
    const post = segs.slice(at + (segs[at] === "blogs" ? 2 : 1));
    if (post.length === 0 || TAXONOMY_SEGMENTS.has(post[0])) return "collection";
    return "article";
  }
  // Dated archive: an article needs a slug after the date parts.
  const y = segs.findIndex((s) => YEAR_RE.test(s));
  if (y >= 0) {
    let i = y + 1;
    while (i < segs.length && /^\d{1,2}$/.test(segs[i])) i++;
    return i < segs.length ? "article" : "collection";
  }

  return segs.length <= 2 ? "page" : "other";
}

/** Same page when keys are equal: host without www, path (case kept) without trailing slash, no scheme/query/hash. */
export function samePageKey(url: string): string {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const path = u.pathname.replace(/\/+$/, "");
    return `${host}${path}`;
  } catch {
    return url;
  }
}

/** queryKey of the last path segment with - and _ as spaces; "" for the root. */
export function slugKey(url: string): string {
  const last = pathOf(url).split("/").filter(Boolean).pop();
  if (!last) return "";
  let seg = last;
  try {
    seg = decodeURIComponent(last);
  } catch {
    /* keep raw */
  }
  return queryKey(seg.replace(/[-_]+/g, " "));
}
