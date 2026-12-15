/**
 * WordPress connector. Page-level types: core REST for content, excerpt, terms and slug; the
 * HUI Connector plugin (`hui/v1`) for SEO meta, JSON-LD and the slug-change redirect.
 * Site-level types: core settings for the tagline; plugin 1.1.0's redirects, robots, llms and
 * templates endpoints for the rest. Everything but redirects needs an Administrator
 * (`manage_options`); redirects need `edit_others_posts`, which connecting already requires.
 *
 * Safety rules that hold for every type:
 * - a post is only touched when its WordPress `link` is the target's URL (a restored or
 *   migrated site can reuse ids for different posts);
 * - every write re-reads the live value in the same call and edits that fresh copy;
 * - every write compares what WordPress stored with what was sent; on a difference the old
 *   value is written back and the write fails;
 * - a value is never written lossily: if a sanitizer would have to change it, it is refused.
 *
 * `write(…, null)` (or `""`) clears a field; that is how an undo restores "nothing set".
 */
import * as cheerio from "cheerio";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import type { ChangeTarget, ChangeType } from "@/lib/queue/types";
import {
  getImageAlt,
  getLink,
  getSection,
  linkPhrase,
  markedBlockState,
  phraseState,
  replaceSection,
  removeImageAlt, setImageAlt,
  setMarkedBlock,
  unlinkPhrase,
  unwrapLink,
  urlMatches,
} from "./content";
import { linkedForm } from "./html-fields";
import {
  sanitizeJsonLd,
  sanitizeLlmsTxt,
  sanitizePlainText,
  sanitizeRobotsTxt,
  sanitizeSectionHtml,
  sanitizeSlug,
} from "./sanitize";
import { ConnectorError, type Connector, type NewPost, type ReadResult, type RobotsInfo, type WriteResult } from "./types";
import { normalizeValue } from "./values";
import { wpClient, WpError, wpOrigin, type WpClient } from "./wp-client";

export type SeoPlugin = "yoast" | "rankmath" | "aioseo" | "none";

export interface WordPressConn {
  wpUrl: string;
  wpUser: string;
  password: string;
  seoPlugin: SeoPlugin | null;
  /** null when the HUI Connector plugin is not installed. */
  pluginVersion: string | null;
  canManageOptions: boolean;
  capabilities: ChangeType[];
}

const META_TYPES = ["seo_title", "meta_description", "canonical", "noindex", "schema_jsonld"] as const;
type MetaType = (typeof META_TYPES)[number];
const CONTENT_TYPES = [
  "image_alt", "broken_link_fix", "content_edit", "faq_section", "summary_block", "internal_link",
] as const;
type ContentType = (typeof CONTENT_TYPES)[number];

/** Types that need nothing but core REST. */
const CORE_TYPES: ChangeType[] = [...CONTENT_TYPES, "excerpt", "post_terms"];
/** Everything this connector applies to one post or page. */
export const PAGE_LEVEL_TYPES: ChangeType[] = [...CORE_TYPES, ...META_TYPES, "slug_change"];
/** Types whose target is the whole site (`siteTarget()`; `redirect` adds `fromPath`). */
export const SITE_LEVEL_TYPES: ChangeType[] = ["redirect", "robots_txt", "llms_txt", "site_tagline", "seo_template"];

/** The redirects, robots, llms and templates endpoints arrived in plugin 1.1.0. */
const SITE_ENDPOINTS_SINCE = "1.1.0";

const META_FIELD: Record<MetaType, string> = {
  seo_title: "seo_title",
  meta_description: "meta_description",
  canonical: "canonical",
  noindex: "noindex",
  schema_jsonld: "jsonld",
};
/** The plugin's own limits (class-hui-meta.php). */
/** The longest value HUI writes per plain-text type (also the owner's edit limits in the queue). */
export const TEXT_LIMIT = {
  seo_title: 300,
  meta_description: 1000,
  canonical: 2000,
  excerpt: 1000,
  image_alt: 300,
  site_tagline: 200,
  seo_template: 300,
} as const;
const MAX_TERMS = 20;
const MAX_TERM_LENGTH = 100;

const UNMAPPED = "This page isn't matched to a WordPress post or page.";
const MOVED = "This page's address in WordPress no longer matches. Run a new check before changing it.";
const UNEXPECTED = "WordPress sent a reply HUI didn't expect.";
const DIFFERENT = "WordPress saved something different from what HUI sent, so HUI put the old value back.";
const UNSAFE = "HUI won't write this value because it would have to change it to make it safe.";

/** True when version `v` (x.y.z) is at least `min`. */
export function versionAtLeast(v: string | null, min: string): boolean {
  if (!v || !/^\d+(\.\d+){0,2}$/.test(v)) return false;
  const a = v.split(".").map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

/** What `/hui/v1/status` (and `users/me`) said about the connection. */
export interface ConnectionStatus {
  pluginVersion: string | null;
  seoPlugin: SeoPlugin | null;
  canManageOptions: boolean;
  /** A real file in the site root shadows anything WordPress serves at that path. */
  physicalRobotsTxt?: boolean;
  physicalLlmsTxt?: boolean;
}

function allowedByStatus(type: ChangeType, s: ConnectionStatus): boolean {
  if (CORE_TYPES.includes(type)) return true;
  // Core settings; no plugin needed.
  if (type === "site_tagline") return s.canManageOptions;
  if (!s.pluginVersion) return false;
  const siteEndpoints = versionAtLeast(s.pluginVersion, SITE_ENDPOINTS_SINCE);
  switch (type) {
    // AIOSEO: the first per-post noindex switches off that post's site-wide robots defaults.
    case "noindex":
      return s.seoPlugin !== "aioseo";
    case "slug_change":
    case "redirect":
      return siteEndpoints;
    case "robots_txt":
      return siteEndpoints && s.canManageOptions && s.physicalRobotsTxt !== true;
    case "llms_txt":
      return siteEndpoints && s.canManageOptions && s.physicalLlmsTxt !== true;
    case "seo_template":
      return siteEndpoints && s.canManageOptions && (s.seoPlugin === "yoast" || s.seoPlugin === "rankmath");
    default:
      return (META_TYPES as readonly ChangeType[]).includes(type);
  }
}

/** The change types a connection can apply, from what `/hui/v1/status` said on connect or refresh. */
export function capabilitiesFor(status: ConnectionStatus): ChangeType[] {
  return [...PAGE_LEVEL_TYPES, ...SITE_LEVEL_TYPES].filter((type) => allowedByStatus(type, status));
}

/** Every `Sitemap:` line in a robots.txt, as `Sitemap: <url>`. */
export function sitemapLines(robots: string): string[] {
  const out: string[] = [];
  for (const line of robots.replace(/\r\n?/g, "\n").split("\n")) {
    const m = /^\s*sitemap\s*:\s*(\S+)\s*$/i.exec(line);
    if (m && !out.includes(`Sitemap: ${m[1]}`)) out.push(`Sitemap: ${m[1]}`);
  }
  return out;
}

// ---------------------------------------------------------------- URLs

const bareHost = (host: string) => host.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");

function parseUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** Decoded path without trailing slashes (`/` for the root), as the plugin stores redirect paths. */
function normPath(pathname: string): string {
  let path = pathname;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    // keep as written
  }
  path = path.replace(/\/+$/, "");
  return path === "" ? "/" : path;
}

/**
 * Same page address: same host (`www.` ignored), same path (trailing slash ignored), and no
 * query string on either. The scheme is ignored: http and https are one site.
 */
export function sameAddress(a: string, b: string): boolean {
  const x = parseUrl(a);
  const y = parseUrl(b);
  if (!x || !y || x.search !== "" || y.search !== "") return false;
  return bareHost(x.hostname) === bareHost(y.hostname) && normPath(x.pathname) === normPath(y.pathname);
}

// ---------------------------------------------------------------- shapes

interface WpPost {
  id: number;
  link: string;
  slug: string;
  status: string;
  content: string;
  excerpt: string;
  categories: number[];
  tags: number[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const rawOf = (v: unknown): string | null => (isRecord(v) && typeof v.raw === "string" ? v.raw : null);
const idList = (v: unknown): number[] =>
  Array.isArray(v) ? v.filter((x): x is number => Number.isInteger(x) && x > 0) : [];
const sameLines = (a: string, b: string) => a.replace(/\r\n?/g, "\n") === b.replace(/\r\n?/g, "\n");
const sameSet = (a: number[], b: number[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
const decodeEntities = (s: string) => cheerio.load(s, null, false).root().text();
const termKey = (name: string) => name.replace(/\s+/g, " ").trim().toLowerCase();
const empty = (v: string | null): v is null | "" => v === null || v.trim() === "";

function refuse(message: string): never {
  throw new ConnectorError(message);
}

export function wordpressConnector(conn: WordPressConn, fetch?: FetchLike): Connector {
  const client: WpClient = wpClient(conn, fetch);
  const siteBase = `${client.origin}/`;
  const siteHost = bareHost(new URL(wpOrigin(conn.wpUrl) ?? client.origin).hostname);

  // -------------------------------------------------------------- supports

  const mapped = (t: ChangeTarget): t is ChangeTarget & { objectType: "post" | "page"; objectId: number } =>
    (t.objectType === "post" || t.objectType === "page") &&
    typeof t.objectId === "number" &&
    Number.isInteger(t.objectId) &&
    t.objectId > 0;

  /** A whole-site target on this site's host (`www.` ignored). */
  function siteWide(t: ChangeTarget): boolean {
    const url = parseUrl(t.url);
    return t.objectType === "site" && url !== null && bareHost(url.hostname) === siteHost;
  }

  function supports(type: ChangeType, target?: ChangeTarget): boolean {
    const known = PAGE_LEVEL_TYPES.includes(type) || SITE_LEVEL_TYPES.includes(type);
    if (!known || !conn.capabilities.includes(type)) return false;
    if (!allowedByStatus(type, conn)) return false;
    if (!target) return true;
    if (SITE_LEVEL_TYPES.includes(type)) {
      if (!siteWide(target)) return false;
      if (type === "redirect") return redirectFrom(target) !== null;
      if (type === "seo_template") return target.templateKey === "post" || target.templateKey === "page";
      return true;
    }
    if (!mapped(target)) return false;
    return type === "post_terms" ? target.objectType === "post" : true;
  }

  // -------------------------------------------------------------- posts

  const routeOf = (t: ChangeTarget) => `/wp/v2/${t.objectType === "page" ? "pages" : "posts"}/${t.objectId}`;
  const POST_FIELDS = "id,link,slug,status,content,excerpt,categories,tags";

  function toPost(v: unknown): WpPost {
    if (!isRecord(v) || typeof v.id !== "number" || typeof v.link !== "string" || typeof v.slug !== "string") {
      throw new ConnectorError(UNEXPECTED);
    }
    const content = rawOf(v.content);
    const excerpt = rawOf(v.excerpt);
    if (content === null) throw new ConnectorError("WordPress didn't let HUI read this page's content.");
    return {
      id: v.id,
      link: v.link,
      slug: v.slug,
      status: typeof v.status === "string" ? v.status : "",
      content,
      excerpt: excerpt ?? "",
      categories: idList(v.categories),
      tags: idList(v.tags),
    };
  }

  /** The live post. Unless `anyAddress`, refuses a post that no longer lives at the target's URL. */
  async function fetchPost(t: ChangeTarget, anyAddress = false): Promise<WpPost> {
    if (!mapped(t)) refuse(UNMAPPED);
    const post = toPost(await client.get(routeOf(t), { context: "edit", _fields: POST_FIELDS }));
    if (post.id !== t.objectId) refuse(UNEXPECTED);
    if (!anyAddress && !sameAddress(post.link, t.url)) refuse(MOVED);
    return post;
  }

  /** Updates one field of the post and returns the stored post. */
  async function savePost(t: ChangeTarget, body: Record<string, unknown>): Promise<WpPost> {
    return toPost(await client.post(routeOf(t), body, { context: "edit", _fields: POST_FIELDS }));
  }

  /** Best effort: put a field back after WordPress stored something we did not send. */
  async function restore(t: ChangeTarget, body: Record<string, unknown>): Promise<boolean> {
    try {
      await savePost(t, body);
      return true;
    } catch {
      return false;
    }
  }

  // -------------------------------------------------------------- resolve

  async function resolve(url: string): Promise<ChangeTarget> {
    const unmapped: ChangeTarget = { url, objectType: null, objectId: null };
    const parsed = parseUrl(url);
    if (!parsed || bareHost(parsed.hostname) !== siteHost || parsed.search !== "") return unmapped;
    const path = normPath(parsed.pathname);

    if (path === "/") {
      let settings: unknown;
      try {
        settings = await client.get("/wp/v2/settings");
      } catch (err) {
        // Editors can't read settings; that is not a broken login.
        if (err instanceof WpError && err.status === 403) return unmapped;
        throw err;
      }
      const front = isRecord(settings) ? settings.page_on_front : null;
      if (typeof front !== "number" || !Number.isInteger(front) || front <= 0) return unmapped;
      const page = await client.get(`/wp/v2/pages/${front}`, { context: "edit", _fields: "id,link,type,slug" });
      if (!isRecord(page) || page.id !== front || typeof page.link !== "string") return unmapped;
      return sameAddress(page.link, url) ? { url, objectType: "page", objectId: front } : unmapped;
    }

    const slug = path.split("/").pop() ?? "";
    if (slug === "") return unmapped;
    const matches: ChangeTarget[] = [];
    for (const kind of ["posts", "pages"] as const) {
      const found = await client.get(`/wp/v2/${kind}`, {
        slug,
        context: "edit",
        _fields: "id,link,type,slug",
        per_page: 100,
      });
      if (!Array.isArray(found)) throw new ConnectorError(UNEXPECTED);
      for (const item of found) {
        const type = kind === "posts" ? "post" : "page";
        if (!isRecord(item) || item.type !== type || typeof item.link !== "string") continue;
        if (typeof item.id !== "number" || !Number.isInteger(item.id) || item.id <= 0) continue;
        if (sameAddress(item.link, url)) matches.push({ url, objectType: type, objectId: item.id });
      }
    }
    return matches.length === 1 ? matches[0] : unmapped;
  }

  // -------------------------------------------------------------- plugin meta

  function metaValue(type: MetaType, res: unknown): string | null {
    if (!isRecord(res)) throw new ConnectorError(UNEXPECTED);
    const v = res[META_FIELD[type]];
    if (type === "noindex") {
      if (v === null) return null;
      if (typeof v !== "boolean") throw new ConnectorError(UNEXPECTED);
      return v ? "noindex" : "index";
    }
    if (v === null) return null;
    if (typeof v !== "string") throw new ConnectorError(UNEXPECTED);
    return v === "" ? null : v;
  }

  /** What to send for a value; `clear` is the plugin's "remove this" for the field. */
  function metaPayload(type: MetaType, value: string | null): string | boolean | null {
    if (type === "noindex") {
      if (empty(value)) return null;
      const v = value.trim().toLowerCase();
      if (v !== "noindex" && v !== "index") refuse("noindex must be index or noindex.");
      return v === "noindex";
    }
    if (empty(value)) return "";
    if (type === "schema_jsonld") return sanitizeJsonLd(value) ?? refuse("HUI won't write this JSON-LD: it isn't a schema type HUI allows.");
    if (type === "canonical") {
      const v = value.trim();
      const url = parseUrl(v);
      if (!url || url.username !== "" || url.password !== "" || v.length > TEXT_LIMIT.canonical || /[\s<>"'\\]/.test(v)) {
        refuse("The canonical must be an http(s) address.");
      }
      return v;
    }
    const clean = sanitizePlainText(value, TEXT_LIMIT[type]);
    if (clean === null || normalizeValue(type, clean) !== normalizeValue(type, value)) refuse(UNSAFE);
    return clean;
  }

  const payloadAsValue = (type: MetaType, payload: string | boolean | null): string | null =>
    typeof payload === "boolean" ? (payload ? "noindex" : "index") : payload === "" ? null : payload;

  async function writeMeta(type: MetaType, t: ChangeTarget, value: string | null): Promise<void> {
    const payload = metaPayload(type, value);
    await fetchPost(t); // address check
    const route = `/hui/v1/meta/${t.objectId}`;
    const field = META_FIELD[type];
    const before = metaValue(type, await client.get(route));
    const stored = metaValue(type, await client.post(route, { [field]: payload }));
    if (normalizeValue(type, stored) === normalizeValue(type, payloadAsValue(type, payload))) return;
    try {
      const old = type === "noindex" ? (before === null ? null : before === "noindex") : (before ?? "");
      await client.post(route, { [field]: old });
    } catch {
      refuse("WordPress saved something different from what HUI sent, and HUI could not put the old value back.");
    }
    refuse(DIFFERENT);
  }

  // -------------------------------------------------------------- content

  /** How many links in the content point at `href`. */
  function linkCount(raw: string, href: string): number {
    const $ = cheerio.load(raw, null, false);
    return $("a[href]")
      .toArray()
      .filter((el) => urlMatches($(el).attr("href") ?? "", href, siteBase)).length;
  }

  function readContent(type: ContentType, t: ChangeTarget, raw: string): ReadResult {
    const fail = (reason: string): ReadResult => ({ ok: false, reason, transient: false });
    switch (type) {
      case "image_alt": {
        if (!t.imageSrc) return fail("No image given.");
        const img = getImageAlt(raw, t.imageSrc, siteBase);
        return img ? { ok: true, value: img.alt } : fail("Image not found exactly once in the post content.");
      }
      case "broken_link_fix": {
        if (!t.linkHref) return fail("No link given.");
        const link = getLink(raw, t.linkHref, siteBase);
        if (link) return { ok: true, value: linkedForm(link.text, t.linkHref) };
        // Fixed only when no link to it is left and its text is there once as plain text.
        if (t.anchorText && linkCount(raw, t.linkHref) === 0) {
          if (phraseState(raw, t.anchorText, t.linkHref, siteBase).unlinked === 1) {
            return { ok: true, value: t.anchorText };
          }
        }
        return fail("Link not found exactly once in the post content.");
      }
      case "internal_link": {
        if (!t.anchorText || !t.linkTo) return fail("No phrase or link target given.");
        const state = phraseState(raw, t.anchorText, t.linkTo, siteBase);
        if (state.linked > 0) return { ok: true, value: linkedForm(t.anchorText, t.linkTo) };
        if (state.unlinked > 0) return { ok: true, value: t.anchorText };
        return fail("Phrase not found in the post content.");
      }
      case "content_edit": {
        if (!t.sectionHeading) return fail("No section heading given.");
        const section = getSection(raw, t.sectionHeading);
        if (section === null) return fail("Section heading not found exactly once in the post content.");
        // HUI can't write an empty section back, so it must never change one: no undo, no apply.
        if (section === "") return fail("This section is empty, so HUI can't change it.");
        return { ok: true, value: section };
      }
      case "faq_section":
      case "summary_block": {
        const m = markedBlockState(raw, type === "faq_section" ? "faq" : "summary");
        if (m.status === "bad") return fail("The post has more than one HUI block of this kind.");
        return { ok: true, value: m.status === "one" ? m.html || null : null };
      }
    }
  }

  /** HTML that the allowlist sanitizer would have to change is refused, never written lossily. */
  function safeHtml(type: ChangeType, value: string): string {
    if (normalizeValue(type, sanitizeSectionHtml(value)) !== normalizeValue(type, value)) refuse(UNSAFE);
    return value;
  }

  function isInternal(href: string): boolean {
    if (/^\/(?![/\\])/.test(href)) return true;
    const url = parseUrl(href);
    return url !== null && bareHost(url.hostname) === siteHost;
  }

  /** The new `content.raw`, or null when the edit's target isn't there exactly once. */
  function editContent(type: ContentType, t: ChangeTarget, raw: string, value: string | null): string | null {
    switch (type) {
      case "image_alt":
        if (!t.imageSrc) return null;
        // null: back to no alt attribute at all (an undo); "" keeps a deliberate empty alt.
        return value === null ? removeImageAlt(raw, t.imageSrc, siteBase) : setImageAlt(raw, t.imageSrc, sanitizeAlt(value), siteBase);
      case "broken_link_fix": {
        if (!t.linkHref || empty(value)) return null;
        const link = getLink(raw, t.linkHref, siteBase);
        if (link) {
          // Fix: the proposed value is the link's own text, left in place without the link.
          return normalizeValue(type, value) === normalizeValue(type, link.text)
            ? unwrapLink(raw, t.linkHref, siteBase)
            : null;
        }
        // Undo: the stored value is the linked form of the same text.
        if (t.anchorText && linkCount(raw, t.linkHref) === 0 && value === linkedForm(t.anchorText, t.linkHref)) {
          return linkPhrase(raw, t.anchorText, t.linkHref);
        }
        return null;
      }
      case "internal_link": {
        if (!t.anchorText || !t.linkTo || empty(value)) return null;
        if (value === linkedForm(t.anchorText, t.linkTo)) {
          return isInternal(t.linkTo) ? linkPhrase(raw, t.anchorText, t.linkTo) : null;
        }
        if (normalizeValue(type, value) === normalizeValue(type, t.anchorText)) {
          return unlinkPhrase(raw, t.anchorText, t.linkTo, siteBase);
        }
        return null;
      }
      case "content_edit":
        if (!t.sectionHeading || empty(value)) return null;
        return replaceSection(raw, t.sectionHeading, safeHtml(type, value));
      case "faq_section":
      case "summary_block":
        return setMarkedBlock(
          raw,
          type === "faq_section" ? "faq" : "summary",
          empty(value) ? null : safeHtml(type, value),
        );
    }
  }

  function sanitizeAlt(value: string | null): string {
    if (empty(value)) return "";
    const clean = sanitizePlainText(value, TEXT_LIMIT.image_alt);
    if (clean === null || normalizeValue("image_alt", clean) !== normalizeValue("image_alt", value)) refuse(UNSAFE);
    return clean;
  }

  async function writeContent(type: ContentType, t: ChangeTarget, value: string | null): Promise<void> {
    const post = await fetchPost(t); // fresh copy, read in this call
    const next = editContent(type, t, post.content, value);
    if (next === null) refuse("HUI couldn't find exactly one place in the post to make this change.");
    if (next === post.content) return;
    const saved = await savePost(t, { content: next });
    if (sameLines(saved.content, next)) return;
    if (await restore(t, { content: post.content })) refuse(DIFFERENT);
    refuse("WordPress saved something different from what HUI sent, and HUI could not put the old content back.");
  }

  // -------------------------------------------------------------- excerpt

  async function writeExcerpt(t: ChangeTarget, value: string | null): Promise<void> {
    let excerpt = "";
    if (!empty(value)) {
      const clean = sanitizePlainText(value, TEXT_LIMIT.excerpt);
      if (clean === null || normalizeValue("excerpt", clean) !== normalizeValue("excerpt", value)) refuse(UNSAFE);
      excerpt = clean;
    }
    const post = await fetchPost(t);
    const saved = await savePost(t, { excerpt });
    if (normalizeValue("excerpt", saved.excerpt) === normalizeValue("excerpt", excerpt)) return;
    if (await restore(t, { excerpt: post.excerpt })) refuse(DIFFERENT);
    refuse("WordPress saved something different from what HUI sent, and HUI could not put the old excerpt back.");
  }

  // -------------------------------------------------------------- terms

  type Taxonomy = "categories" | "tags";

  async function termNames(taxonomy: Taxonomy, ids: number[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const found = await client.get(`/wp/v2/${taxonomy}`, {
      include: ids.join(","),
      per_page: 100,
      context: "edit",
      _fields: "id,name",
    });
    if (!Array.isArray(found)) throw new ConnectorError(UNEXPECTED);
    const names = new Map<number, string>();
    for (const term of found) {
      if (isRecord(term) && typeof term.id === "number" && typeof term.name === "string") {
        names.set(term.id, decodeEntities(term.name));
      }
    }
    if (ids.some((id) => !names.has(id))) throw new ConnectorError(UNEXPECTED);
    return ids.map((id) => names.get(id)!);
  }

  /** Ids of terms whose name is exactly `name` (case-insensitive). */
  async function findTerm(taxonomy: Taxonomy, name: string): Promise<number[]> {
    const found = await client.get(`/wp/v2/${taxonomy}`, {
      search: name,
      per_page: 100,
      context: "edit",
      _fields: "id,name",
    });
    if (!Array.isArray(found)) throw new ConnectorError(UNEXPECTED);
    return found
      .filter((term): term is { id: number; name: string } =>
        isRecord(term) && typeof term.id === "number" && typeof term.name === "string")
      .filter((term) => termKey(decodeEntities(term.name)) === termKey(name))
      .map((term) => term.id);
  }

  async function tagId(name: string): Promise<number> {
    const existing = await findTerm("tags", name);
    if (existing.length > 0) return existing[0];
    try {
      const created = await client.post("/wp/v2/tags", { name }, { _fields: "id,name" });
      if (isRecord(created) && typeof created.id === "number") return created.id;
    } catch (err) {
      // WordPress names the existing tag when the search above missed it.
      const data = err instanceof WpError && err.code === "term_exists" && isRecord(err.data) ? err.data : null;
      if (data && typeof data.term_id === "number") return data.term_id;
      throw err;
    }
    throw new ConnectorError(UNEXPECTED);
  }

  function parseTerms(value: string | null): { categories?: string[]; tags?: string[] } {
    const bad = 'Terms must look like {"categories":["Name"],"tags":["Name"]}.';
    let parsed: unknown;
    try {
      parsed = JSON.parse(value ?? "");
    } catch {
      refuse(bad);
    }
    if (!isRecord(parsed) || Object.keys(parsed).some((k) => k !== "categories" && k !== "tags")) refuse(bad);
    const out: { categories?: string[]; tags?: string[] } = {};
    for (const key of ["categories", "tags"] as const) {
      const list = parsed[key];
      if (list === undefined) continue;
      if (!Array.isArray(list) || list.length > MAX_TERMS) refuse(bad);
      const names: string[] = [];
      for (const item of list) {
        if (typeof item !== "string") refuse(bad);
        const clean = sanitizePlainText(item, MAX_TERM_LENGTH);
        if (clean === null || termKey(clean) !== termKey(item)) refuse(UNSAFE);
        if (!names.some((n) => termKey(n) === termKey(clean))) names.push(clean);
      }
      out[key] = names;
    }
    if (out.categories === undefined && out.tags === undefined) refuse(bad);
    // WordPress would silently file the post under the default category instead.
    if (out.categories?.length === 0) refuse("A post needs at least one category.");
    return out;
  }

  async function readTerms(post: WpPost): Promise<string> {
    return JSON.stringify({
      categories: await termNames("categories", post.categories),
      tags: await termNames("tags", post.tags),
    });
  }

  async function writeTerms(t: ChangeTarget, value: string | null): Promise<void> {
    const wanted = parseTerms(value);
    const post = await fetchPost(t);
    const body: { categories?: number[]; tags?: number[] } = {};
    if (wanted.categories) {
      body.categories = [];
      for (const name of wanted.categories) {
        const ids = await findTerm("categories", name);
        if (ids.length === 0) refuse(`The category "${name}" doesn't exist on this site. HUI only uses existing categories.`);
        if (ids.length > 1) refuse(`This site has more than one category called "${name}".`);
        body.categories.push(ids[0]);
      }
    }
    if (wanted.tags) {
      body.tags = [];
      for (const name of wanted.tags) body.tags.push(await tagId(name));
    }
    const saved = await savePost(t, body);
    const ok =
      (!body.categories || sameSet(saved.categories, body.categories)) &&
      (!body.tags || sameSet(saved.tags, body.tags));
    if (ok) return;
    if (await restore(t, { categories: post.categories, tags: post.tags })) refuse(DIFFERENT);
    refuse("WordPress saved different terms from what HUI sent, and HUI could not put the old ones back.");
  }

  async function categories(): Promise<{ names: string[]; defaultName: string | null }> {
    const byId = new Map((await categoryOptions()).map((t) => [t.id, t.name]));
    let defaultName: string | null = null;
    try {
      const settings = await client.get("/wp/v2/settings");
      if (isRecord(settings) && typeof settings.default_category === "number") defaultName = byId.get(settings.default_category) ?? null;
    } catch (err) {
      // Settings need manage_options; without them the default category is unknown.
      if (err instanceof ConnectorError && err.authFailed) throw err;
    }
    return { names: [...byId.values()], defaultName };
  }

  async function categoryOptions(): Promise<{ id: number; name: string }[]> {
    const found = await client.get("/wp/v2/categories", { per_page: 100, context: "edit", _fields: "id,name" });
    if (!Array.isArray(found)) throw new ConnectorError(UNEXPECTED);
    return found
      .filter((t): t is { id: number; name: string } => isRecord(t) && Number.isInteger(t.id) && (t.id as number) > 0 && typeof t.name === "string")
      .map((t) => ({ id: t.id, name: decodeEntities(t.name) }));
  }

  // -------------------------------------------------------------- new posts

  async function createPost(input: NewPost): Promise<{ id: number; link: string; status?: string }> {
    const body: Record<string, unknown> = {
      title: input.title,
      content: input.html,
      slug: input.slug,
      excerpt: input.excerpt,
      status: input.status,
    };
    if (input.categoryId !== null) body.categories = [input.categoryId];
    const made = await client.post("/wp/v2/posts", body, { _fields: "id,link,status" });
    if (!isRecord(made) || !Number.isInteger(made.id) || (made.id as number) <= 0 || typeof made.link !== "string") {
      throw new ConnectorError(UNEXPECTED);
    }
    // WordPress may store another status than asked (a Contributor's post goes to `pending`).
    return { id: made.id as number, link: made.link, ...(typeof made.status === "string" ? { status: made.status } : {}) };
  }

  /** WordPress's `date_gmt` (`2026-12-15T10:00:00`, no zone) as a Date; null when missing or malformed. */
  function gmtDate(v: unknown): Date | null {
    if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(v)) return null;
    const d = new Date(`${v}Z`);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  async function findPostBySlug(slug: string): Promise<{ id: number; link: string; title: string; dateGmt: Date | null }[]> {
    const found = await client.get("/wp/v2/posts", { slug, status: "any", context: "edit", per_page: 10, _fields: "id,link,slug,title,date_gmt" });
    if (!Array.isArray(found)) throw new ConnectorError(UNEXPECTED);
    return found
      .filter((p): p is Record<string, unknown> => isRecord(p) && Number.isInteger(p.id) && (p.id as number) > 0 && typeof p.link === "string" && p.slug === slug)
      .map((p) => ({ id: p.id as number, link: p.link as string, title: rawOf(p.title) ?? "", dateGmt: gmtDate(p.date_gmt) }));
  }

  async function postStatus(id: number): Promise<string | null> {
    if (!Number.isInteger(id) || id <= 0) refuse(UNMAPPED);
    try {
      const post = await client.get(`/wp/v2/posts/${id}`, { context: "edit", _fields: "id,status" });
      if (!isRecord(post) || post.id !== id || typeof post.status !== "string") throw new ConnectorError(UNEXPECTED);
      return post.status;
    } catch (err) {
      if (err instanceof WpError && (err.status === 404 || err.status === 410)) return null;
      throw err;
    }
  }

  async function trashPost(id: number): Promise<"trashed" | "gone"> {
    if (!Number.isInteger(id) || id <= 0) refuse(UNMAPPED);
    try {
      // No `force`: WordPress moves the post to its trash, where the owner can restore it.
      await client.del(`/wp/v2/posts/${id}`, { _fields: "id" });
      return "trashed";
    } catch (err) {
      // 404: deleted for good; 410: already in the trash.
      if (err instanceof WpError && (err.status === 404 || err.status === 410)) return "gone";
      throw err;
    }
  }

  // -------------------------------------------------------------- slug

  /** The post's URL with its last path segment (the slug) swapped; null when the URL doesn't end in the slug. */
  function linkWithSlug(post: WpPost, slug: string): string | null {
    const url = parseUrl(post.link);
    if (!url || url.search !== "") return null;
    const parts = url.pathname.split("/");
    const last = parts.at(-1) === "" ? parts.length - 2 : parts.length - 1;
    if (last < 1 || normPath(`/${parts[last]}`) !== `/${post.slug}`) return null;
    parts[last] = slug;
    url.pathname = parts.join("/");
    return url.toString();
  }

  const pathOf = (link: string) => normPath(parseUrl(link)?.pathname ?? "/");

  /**
   * Removes the HUI redirect that starts at `fromLink`'s path. Only called when that path is
   * a live page again, where the plugin never serves a redirect (it acts on 404s only), so
   * nothing that works can be lost.
   */
  async function dropRedirect(fromLink: string): Promise<void> {
    const list = await client.get("/hui/v1/redirects");
    if (!Array.isArray(list)) throw new ConnectorError(UNEXPECTED);
    const from = pathOf(fromLink);
    if (list.some((r) => isRecord(r) && r.from === from)) await client.del("/hui/v1/redirects", { from });
  }

  async function writeSlug(t: ChangeTarget, value: string | null): Promise<void> {
    const slug = empty(value) ? null : sanitizeSlug(value);
    if (slug === null || slug !== value?.trim()) refuse("That isn't a slug HUI can use.");
    const post = await fetchPost(t, true);
    if (post.status !== "publish") refuse("HUI only changes the address of published pages.");

    if (post.slug === slug) {
      // Already there: an earlier attempt changed the slug but its reply was lost. Finish it.
      if (sameAddress(post.link, t.url)) {
        // Undo: the page is back at the target's address; its redirect may still be stored.
        await dropRedirect(post.link);
        return;
      }
      // Apply: the target is the old address. It must redirect here, or the change is not kept.
      const oldSlug = parseUrl(t.url)?.pathname.split("/").filter((part) => part !== "").pop() ?? "";
      const oldLink = oldSlug === "" ? null : linkWithSlug(post, oldSlug);
      if (oldLink === null || !sameAddress(oldLink, t.url)) refuse(MOVED);
      await ensureRedirect(t, t.url, post.link, sanitizeSlug(oldSlug) === oldSlug ? oldSlug : null);
      return;
    }
    const next = linkWithSlug(post, slug);
    if (next === null) refuse("This page's address doesn't end in its slug, so HUI can't change it.");
    const applying = sameAddress(post.link, t.url);
    const undoing = !applying && sameAddress(next, t.url);
    if (!applying && !undoing) refuse(MOVED);

    const saved = await savePost(t, { slug });
    if (saved.slug !== slug || !sameAddress(saved.link, next)) {
      const back = await restore(t, { slug: post.slug });
      refuse(
        back
          ? "WordPress chose a different address than HUI asked for, so HUI put the old one back."
          : "WordPress chose a different address than HUI asked for, and HUI could not put the old one back.",
      );
    }

    if (undoing) {
      // The redirect is inert now that its path is a live page again; remove it.
      await dropRedirect(saved.link);
      return;
    }
    await ensureRedirect(t, post.link, saved.link, post.slug);
  }

  /**
   * Saves the redirect old address → new address (the plugin's POST is an upsert, so this is
   * safe to repeat). No redirect, no slug change: when WordPress refuses it, the old slug is
   * put back so the old address is never left to 404. A transient failure is re-thrown as it
   * is; the retry lands in the "already there" branch and tries again.
   */
  async function ensureRedirect(t: ChangeTarget, oldLink: string, newLink: string, oldSlug: string | null): Promise<void> {
    try {
      await client.post("/hui/v1/redirects", { from: pathOf(oldLink), to: newLink });
    } catch (err) {
      if (err instanceof ConnectorError && err.transient) throw err;
      const back = oldSlug !== null && (await restore(t, { slug: oldSlug }));
      if (!back) {
        refuse("HUI changed the address but could not save the redirect or put the old address back. Check this page in WordPress.");
      }
      throw err;
    }
  }

  // -------------------------------------------------------------- site: recovery

  /**
   * One site-wide value being changed: how to read it, how to put `before` back, and when
   * two values are the same. Used whenever a write's outcome isn't what was sent.
   */
  interface Guard {
    /** e.g. "robots.txt", "redirect", "tagline". */
    noun: string;
    before: string | null;
    read: () => Promise<string | null>;
    restore: () => Promise<unknown>;
    same: (a: string | null, b: string | null) => boolean;
  }

  /** The live value, or undefined when it can't be read. */
  async function tryRead(g: Guard): Promise<string | null | undefined> {
    try {
      return await g.read();
    } catch {
      return undefined;
    }
  }

  /** Puts `before` back unless it is already there; reports what the site holds afterwards. */
  async function restoreBefore(g: Guard): Promise<{ back: boolean; live: string | null | undefined }> {
    let live = await tryRead(g);
    if (live !== undefined && g.same(live, g.before)) return { back: true, live };
    try {
      await g.restore();
    } catch {
      // judged by the read below
    }
    live = await tryRead(g);
    return { back: live !== undefined && g.same(live, g.before), live };
  }

  function shownValue(live: string | null | undefined): string {
    if (live === undefined) return "HUI couldn't read what is there now. Check it in WordPress.";
    if (live === null) return "It is now empty (the WordPress default).";
    if (live.length <= 120 && !live.includes("\n")) return `It is now "${live}".`;
    return "Check it in WordPress.";
  }

  /**
   * Called when a write did not end as sent: WordPress stored something else (`mismatch`), or
   * the write's reply never confirmed it (`unconfirmed`: 5xx, timeout, network; the change may
   * have been made). Always fails. Transient only when the site is confirmed back at `before`
   * after an unconfirmed write, so a retry starts from a known state.
   */
  async function recover(g: Guard, reason: "mismatch" | "unconfirmed"): Promise<never> {
    const { back, live } = await restoreBefore(g);
    const what =
      reason === "mismatch"
        ? `WordPress saved a different ${g.noun} from the one HUI sent`
        : `WordPress didn't confirm the change to the ${g.noun}`;
    if (back) {
      throw new ConnectorError(
        reason === "mismatch"
          ? `${what}, so HUI put the old value back.`
          : `${what}, so HUI made sure the old value is in place. Try again later.`,
        { transient: reason === "unconfirmed", liveValue: live },
      );
    }
    throw new ConnectorError(`${what}, and HUI could not put the old value back. ${shownValue(live)}`, {
      liveValue: live,
    });
  }

  /** Runs a write; a reply that doesn't confirm it (5xx, timeout, network) goes to `recover`. */
  async function guarded<T>(g: Guard, send: () => Promise<T>): Promise<T> {
    try {
      return await send();
    } catch (err) {
      if (err instanceof ConnectorError && err.transient && !err.authFailed) return recover(g, "unconfirmed");
      throw err;
    }
  }

  // -------------------------------------------------------------- site: redirects

  /** The target's `fromPath` as the plugin stores it; null unless it is a plain path that isn't the root. */
  function redirectFrom(t: ChangeTarget): string | null {
    const raw = t.fromPath?.trim() ?? "";
    if (!raw.startsWith("/") || raw.startsWith("//") || /[\s?#\\]/.test(raw) || raw.includes("://")) return null;
    const path = normPath(raw);
    return path === "/" || path.length > 300 || /[\u0000-\u001f\u007f<>"]/.test(path) ? null : path;
  }

  const REDIRECT_CONFLICTS: Record<string, string> = {
    hui_redirect_live_page: "That address is a live page on this site, so HUI won't redirect it.",
    hui_redirect_loop: "A redirect can't point to its own address.",
    hui_redirect_chain: "This would chain two redirects. Point the redirect at the final page instead.",
    hui_redirects_full: "This site already has 500 HUI redirects. Remove one in WordPress first.",
  };

  async function readRedirect(from: string): Promise<string | null> {
    const list = await client.get("/hui/v1/redirects");
    if (!Array.isArray(list)) throw new ConnectorError(UNEXPECTED);
    const entry = list.find((r) => isRecord(r) && r.from === from);
    if (entry === undefined) return null;
    if (typeof entry.to !== "string" || entry.to === "") throw new ConnectorError(UNEXPECTED);
    return entry.to;
  }

  function redirectDestination(value: string): string {
    const v = value.trim();
    const url = parseUrl(v);
    if (!url || url.username !== "" || url.password !== "" || v.length > 2000 || /[\s<>"'\\]/.test(v)) {
      refuse("A redirect must point to an http(s) address on this site.");
    }
    if (bareHost(url.hostname) !== siteHost) refuse("A redirect must point to an address on this site.");
    return v;
  }

  /** Sets (or with null, deletes) one redirect; returns what the plugin stored. */
  async function putRedirect(from: string, to: string | null): Promise<string | null> {
    if (to === null) {
      const res = await client.del("/hui/v1/redirects", { from });
      if (!isRecord(res) || typeof res.deleted !== "boolean") throw new ConnectorError(UNEXPECTED);
      return null;
    }
    try {
      const res = await client.post("/hui/v1/redirects", { from, to });
      if (!isRecord(res) || res.from !== from || typeof res.to !== "string") throw new ConnectorError(UNEXPECTED);
      return res.to;
    } catch (err) {
      const copy = err instanceof WpError && err.status === 409 && err.code ? REDIRECT_CONFLICTS[err.code] : undefined;
      if (copy) refuse(copy);
      throw err;
    }
  }

  async function writeRedirect(t: ChangeTarget, value: string | null): Promise<void> {
    const from = redirectFrom(t) ?? refuse("That isn't a path HUI can redirect.");
    const to = empty(value) ? null : redirectDestination(value);
    const before = await readRedirect(from);
    if (before === to) return;
    const g: Guard = {
      noun: "redirect",
      before,
      read: () => readRedirect(from),
      restore: () => putRedirect(from, before),
      same: (a, b) => a === b,
    };
    const stored = await guarded(g, () => putRedirect(from, to));
    if (stored !== to) await recover(g, "mismatch");
  }

  // -------------------------------------------------------------- site: robots.txt, llms.txt

  type SiteFile = "robots_txt" | "llms_txt";
  interface FileState {
    text: string | null;
    physical: boolean;
    discouraged: boolean;
    serving: boolean;
  }

  const fileRoute = (type: SiteFile) => (type === "robots_txt" ? "/hui/v1/robots" : "/hui/v1/llms");
  const fileName = (type: SiteFile) => (type === "robots_txt" ? "robots.txt" : "llms.txt");
  const physicalMessage = (type: SiteFile) =>
    `This site has a real ${fileName(type)} file, so HUI can't change it. Edit that file instead.`;

  function toFileState(v: unknown): FileState {
    if (!isRecord(v) || (v.text !== null && typeof v.text !== "string") || typeof v.physical !== "boolean") {
      throw new ConnectorError(UNEXPECTED);
    }
    return {
      text: v.text === "" ? null : (v.text as string | null),
      physical: v.physical,
      discouraged: v.discouraged === true,
      serving: v.serving === true,
    };
  }

  /** Unless `allowPhysical`, refuses while a real file shadows HUI's text. */
  async function readFile(type: SiteFile, allowPhysical = false): Promise<FileState> {
    const state = toFileState(await client.get(fileRoute(type)));
    if (state.physical && !allowPhysical) refuse(physicalMessage(type));
    return state;
  }

  async function postFile(type: SiteFile, text: string): Promise<FileState> {
    try {
      return toFileState(await client.post(fileRoute(type), { text }));
    } catch (err) {
      if (err instanceof WpError && err.code === "hui_physical_file") refuse(physicalMessage(type));
      throw err;
    }
  }

  /** The text to send ("" removes); refused when its sanitizer would have to change it. */
  function fileText(type: SiteFile, value: string | null): string {
    if (empty(value)) return "";
    const clean = type === "robots_txt" ? sanitizeRobotsTxt(value) : sanitizeLlmsTxt(value);
    if (clean === null || normalizeValue(type, clean) !== normalizeValue(type, value)) refuse(UNSAFE);
    return normalizeValue(type, clean) ?? "";
  }

  const DISCOURAGED_NOTE =
    'Saved, but WordPress isn\'t serving it: "Discourage search engines from indexing this site" is on (Settings > Reading). It goes live when that is turned off.';
  const LLMS_UNREACHABLE =
    "Your web server doesn't pass /llms.txt to WordPress, so nobody can see it. HUI removed what it saved. Ask your host to send requests for missing files to WordPress.";

  async function writeFile(type: SiteFile, value: string | null): Promise<WriteResult> {
    const text = fileText(type, value);
    // Removing HUI's text (an undo) is always allowed, even once a real file has appeared.
    const before = await readFile(type, text === "");
    const g: Guard = {
      noun: fileName(type),
      before: before.text,
      read: async () => (await readFile(type, true)).text,
      restore: () => postFile(type, before.text ?? ""),
      same: (a, b) => normalizeValue(type, a) === normalizeValue(type, b),
    };
    const saved = await guarded(g, () => postFile(type, text));
    if (normalizeValue(type, saved.text) !== normalizeValue(type, text)) await recover(g, "mismatch");
    if (text === "") return { note: null };
    if (type === "llms_txt") {
      await verifyLlms(text, g);
      return { note: null };
    }
    if (!saved.serving) {
      return {
        note: saved.discouraged
          ? DISCOURAGED_NOTE
          : "Saved, but WordPress isn't serving it yet. Check robots.txt on your site.",
      };
    }
    return { note: null };
  }

  /**
   * The plugin answers /llms.txt from inside WordPress, which only works when the web server
   * passes the request on. Check it as a visitor would (a query string gets past most
   * caches); if it isn't served as saved, put the old text back.
   */
  async function verifyLlms(text: string, g: Guard): Promise<void> {
    let res: { status: number; text: string } | null = null;
    let checkTransient = false;
    try {
      res = await client.getPublic("/llms.txt", { hui_check: Date.now() });
    } catch (err) {
      checkTransient = err instanceof ConnectorError && err.transient;
    }
    if (res && res.status === 200 && normalizeValue("llms_txt", res.text) === normalizeValue("llms_txt", text)) return;

    const { back, live } = await restoreBefore(g);
    const couldNotCheck = res === null || res.status === 429 || res.status >= 500;
    let message: string;
    if (couldNotCheck) {
      message = "HUI couldn't check /llms.txt on your site just now, so it put the old llms.txt back. Try again later.";
    } else if (res!.status === 403) {
      message =
        "Your site refused HUI's check of /llms.txt (a firewall or security plugin may block it), so HUI put the old llms.txt back.";
    } else if (res!.status === 200) {
      message =
        "/llms.txt on your site shows something other than what HUI saved (a cache or another plugin may answer it), so HUI put the old llms.txt back.";
    } else {
      message = LLMS_UNREACHABLE;
    }
    if (back) {
      throw new ConnectorError(message, {
        transient: couldNotCheck && (res !== null || checkTransient),
        liveValue: live,
      });
    }
    throw new ConnectorError(
      `HUI's llms.txt isn't served as saved on your site, and HUI couldn't put the old llms.txt back. ${shownValue(live)}`,
      { liveValue: live },
    );
  }

  async function robotsTxt(): Promise<RobotsInfo> {
    if (!supports("robots_txt")) refuse("HUI can't read robots.txt settings on this WordPress site.");
    const state = toFileState(await client.get("/hui/v1/robots"));
    const live = await client.getPublic("/robots.txt");
    const served = live.status === 200 ? live.text : null;
    // Both: the served text may be WordPress's default (with the SEO plugin's sitemap) or HUI's.
    const sitemaps = [...new Set([...sitemapLines(served ?? ""), ...sitemapLines(state.text ?? "")])];
    return { stored: state.text, served, physical: state.physical, discouraged: state.discouraged, sitemaps };
  }

  // -------------------------------------------------------------- site: tagline

  async function readTagline(): Promise<string | null> {
    const settings = await client.get("/wp/v2/settings");
    if (!isRecord(settings) || typeof settings.description !== "string") throw new ConnectorError(UNEXPECTED);
    // WordPress stores the tagline HTML-escaped (`&amp;`).
    const text = decodeEntities(settings.description);
    return text.trim() === "" ? null : text;
  }

  async function writeTagline(value: string | null): Promise<void> {
    let description = "";
    if (!empty(value)) {
      const clean = sanitizePlainText(value, TEXT_LIMIT.site_tagline);
      if (clean === null || normalizeValue("site_tagline", clean) !== normalizeValue("site_tagline", value)) refuse(UNSAFE);
      description = clean;
    }
    const before = await readTagline();
    const g: Guard = {
      noun: "tagline",
      before,
      read: readTagline,
      restore: () => client.post("/wp/v2/settings", { description: before ?? "" }),
      same: (a, b) => normalizeValue("site_tagline", a) === normalizeValue("site_tagline", b),
    };
    const saved = await guarded(g, () => client.post("/wp/v2/settings", { description }));
    if (!isRecord(saved) || typeof saved.description !== "string") throw new ConnectorError(UNEXPECTED);
    const stored = decodeEntities(saved.description);
    if (!g.same(stored, description)) await recover(g, "mismatch");
  }

  // -------------------------------------------------------------- site: title templates

  type TemplateKey = "post" | "page";

  async function readTemplate(key: TemplateKey): Promise<string | null> {
    const state = await client.get("/hui/v1/templates");
    if (!isRecord(state)) throw new ConnectorError(UNEXPECTED);
    if (state.supported !== true) refuse("Title templates can only be changed with Yoast SEO or Rank Math.");
    const v = state[key];
    if (v !== null && typeof v !== "string") throw new ConnectorError(UNEXPECTED);
    return v === "" ? null : v;
  }

  /**
   * Sends one template; returns what is stored. A 500 `hui_write_failed` means the SEO
   * plugin's option was written but isn't what was sent: `failed`, read back by the caller.
   */
  async function postTemplate(key: TemplateKey, value: string | null): Promise<{ stored: string | null; failed: boolean }> {
    try {
      const res = await client.post("/hui/v1/templates", { [key]: value });
      if (!isRecord(res) || (res[key] !== null && typeof res[key] !== "string")) throw new ConnectorError(UNEXPECTED);
      const stored = res[key] as string | null;
      return { stored: stored === "" ? null : stored, failed: false };
    } catch (err) {
      if (err instanceof WpError && err.code === "hui_write_failed") return { stored: null, failed: true };
      if (err instanceof WpError && err.code === "hui_templates_unsupported") {
        refuse("Title templates can only be changed with Yoast SEO or Rank Math.");
      }
      throw err;
    }
  }

  async function writeTemplate(t: ChangeTarget, value: string | null): Promise<void> {
    const key: TemplateKey = t.templateKey === "page" ? "page" : "post";
    let template: string | null = null;
    if (!empty(value)) {
      const clean = sanitizePlainText(value, TEXT_LIMIT.seo_template);
      if (clean === null || clean !== value.trim()) refuse(UNSAFE);
      template = clean;
    }
    const before = await readTemplate(key);
    const g: Guard = {
      noun: `${key} title template`,
      before,
      read: () => readTemplate(key),
      restore: () => postTemplate(key, before),
      same: (a, b) => a === b,
    };
    const sent = await guarded(g, () => postTemplate(key, template));
    if (sent.failed || sent.stored !== template) await recover(g, "mismatch");
  }

  // -------------------------------------------------------------- read / write

  async function readSite(type: ChangeType, t: ChangeTarget): Promise<string | null> {
    switch (type) {
      case "redirect":
        return readRedirect(redirectFrom(t) ?? refuse(UNMAPPED));
      case "robots_txt":
      case "llms_txt":
        return (await readFile(type)).text;
      case "site_tagline":
        return readTagline();
      default:
        return readTemplate(t.templateKey === "page" ? "page" : "post");
    }
  }

  async function writeSite(type: ChangeType, t: ChangeTarget, value: string | null): Promise<WriteResult | void> {
    switch (type) {
      case "redirect":
        return writeRedirect(t, value);
      case "robots_txt":
      case "llms_txt":
        return writeFile(type, value);
      case "site_tagline":
        return writeTagline(value);
      default:
        return writeTemplate(t, value);
    }
  }

  async function read(type: ChangeType, target: ChangeTarget): Promise<ReadResult> {
    if (!supports(type)) return { ok: false, reason: "HUI can't read this on this WordPress site.", transient: false };
    if (!supports(type, target)) return { ok: false, reason: UNMAPPED, transient: false };
    try {
      if (SITE_LEVEL_TYPES.includes(type)) return { ok: true, value: await readSite(type, target) };
      const post = await fetchPost(target, type === "slug_change");
      if ((META_TYPES as readonly ChangeType[]).includes(type)) {
        const res = await client.get(`/hui/v1/meta/${target.objectId}`);
        return { ok: true, value: metaValue(type as MetaType, res) };
      }
      if ((CONTENT_TYPES as readonly ChangeType[]).includes(type)) {
        return readContent(type as ContentType, target, post.content);
      }
      if (type === "excerpt") return { ok: true, value: post.excerpt.trim() === "" ? null : post.excerpt };
      if (type === "post_terms") return { ok: true, value: await readTerms(post) };
      return { ok: true, value: post.slug };
    } catch (err) {
      // A rejected login is the caller's to act on (mark the connection); everything else is a failed read.
      if (err instanceof ConnectorError && !err.authFailed) {
        return { ok: false, reason: err.message, transient: err.transient };
      }
      throw err;
    }
  }

  async function write(type: ChangeType, target: ChangeTarget, value: string | null): Promise<WriteResult | void> {
    if (!supports(type)) refuse("HUI can't make this change on this WordPress site.");
    if (!supports(type, target)) refuse(UNMAPPED);
    if (SITE_LEVEL_TYPES.includes(type)) return writeSite(type, target, value);
    if ((META_TYPES as readonly ChangeType[]).includes(type)) return writeMeta(type as MetaType, target, value);
    if ((CONTENT_TYPES as readonly ChangeType[]).includes(type)) {
      return writeContent(type as ContentType, target, value);
    }
    if (type === "excerpt") return writeExcerpt(target, value);
    if (type === "post_terms") return writeTerms(target, value);
    return writeSlug(target, value);
  }

  return { platform: "wordpress", supports, resolve, read, write, robotsTxt, categories, categoryOptions, createPost, findPostBySlug, postStatus, trashPost };
}
