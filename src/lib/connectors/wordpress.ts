/**
 * WordPress connector, page-level types. Core REST for content, excerpt, terms and slug; the
 * HUI Connector plugin (`hui/v1`) for SEO meta, JSON-LD and the slug-change redirect.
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
  setImageAlt,
  setMarkedBlock,
  unlinkPhrase,
  unwrapLink,
  urlMatches,
} from "./content";
import { linkedForm } from "./html-fields";
import { sanitizeJsonLd, sanitizePlainText, sanitizeSectionHtml, sanitizeSlug } from "./sanitize";
import { ConnectorError, type Connector, type ReadResult } from "./types";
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
/** Everything this connector applies to one post or page. Site-level types are not here. */
export const PAGE_LEVEL_TYPES: ChangeType[] = [...CORE_TYPES, ...META_TYPES, "slug_change"];

/** The redirects endpoint (used by `slug_change`) arrived in plugin 1.1.0. */
const REDIRECTS_SINCE = "1.1.0";

const META_FIELD: Record<MetaType, string> = {
  seo_title: "seo_title",
  meta_description: "meta_description",
  canonical: "canonical",
  noindex: "noindex",
  schema_jsonld: "jsonld",
};
/** The plugin's own limits (class-hui-meta.php). */
const TEXT_LIMIT = { seo_title: 300, meta_description: 1000, canonical: 2000, excerpt: 1000 };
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

function allowedByStatus(
  type: ChangeType,
  s: { pluginVersion: string | null; seoPlugin: SeoPlugin | null },
): boolean {
  if (CORE_TYPES.includes(type)) return true;
  if (!s.pluginVersion) return false;
  // AIOSEO: the first per-post noindex switches off that post's site-wide robots defaults.
  if (type === "noindex") return s.seoPlugin !== "aioseo";
  if (type === "slug_change") return versionAtLeast(s.pluginVersion, REDIRECTS_SINCE);
  return (META_TYPES as readonly ChangeType[]).includes(type);
}

/** The change types a connection can apply, from what `/hui/v1/status` said at connect time. */
export function capabilitiesFor(status: {
  pluginVersion: string | null;
  seoPlugin: SeoPlugin | null;
  canManageOptions: boolean;
}): ChangeType[] {
  return PAGE_LEVEL_TYPES.filter((type) => allowedByStatus(type, status));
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

  function supports(type: ChangeType, target?: ChangeTarget): boolean {
    if (!PAGE_LEVEL_TYPES.includes(type) || !conn.capabilities.includes(type)) return false;
    if (!allowedByStatus(type, conn)) return false;
    if (!target) return true;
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
        return setImageAlt(raw, t.imageSrc, sanitizeAlt(value), siteBase);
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
    const clean = sanitizePlainText(value, 300);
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

  // -------------------------------------------------------------- read / write

  async function read(type: ChangeType, target: ChangeTarget): Promise<ReadResult> {
    if (!supports(type)) return { ok: false, reason: "HUI can't read this on this WordPress site.", transient: false };
    if (!supports(type, target)) return { ok: false, reason: UNMAPPED, transient: false };
    try {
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

  async function write(type: ChangeType, target: ChangeTarget, value: string | null): Promise<void> {
    if (!supports(type)) refuse("HUI can't make this change on this WordPress site.");
    if (!supports(type, target)) refuse(UNMAPPED);
    if ((META_TYPES as readonly ChangeType[]).includes(type)) return writeMeta(type as MetaType, target, value);
    if ((CONTENT_TYPES as readonly ChangeType[]).includes(type)) {
      return writeContent(type as ContentType, target, value);
    }
    if (type === "excerpt") return writeExcerpt(target, value);
    if (type === "post_terms") return writeTerms(target, value);
    return writeSlug(target, value);
  }

  return { platform: "wordpress", supports, resolve, read, write };
}
