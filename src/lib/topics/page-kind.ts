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
const LISTING_SEGMENTS = new Set(["category", "collections", "product-category"]);
const OTHER_SEGMENTS = new Set(["cart", "checkout", "account", "login", "search", "wp-admin", "feed", "tag", "author"]);

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

export function pageKind(url: string, siteUrl: string): PageKind {
  void siteUrl;
  const segs = pathOf(url)
    .split("/")
    .filter(Boolean)
    .map((s) => s.toLowerCase());
  if (segs.length === 0) return "home";
  const first = segs[0];

  // Blog-like: an article when a post segment follows the listing segment, otherwise the blog index.
  const at = segs.findIndex((s) => BLOG_SEGMENTS.has(s) || s === "blogs");
  if (at >= 0) {
    const rest = segs.length - at - 1;
    const need = segs[at] === "blogs" ? 2 : 1;
    return rest >= need ? "article" : "collection";
  }
  if (isBlogLikePath(`/${segs.join("/")}/`)) return "article";

  if (LISTING_SEGMENTS.has(first)) return "collection";
  if (first === "products" || first === "product") return "product";
  if (first === "pages") return "page";
  if (OTHER_SEGMENTS.has(first)) return "other";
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
