/**
 * Shopify connector: maps a storefront URL to a product, collection, page or blog article by
 * handle, and reads and writes through the Admin GraphQL API: its SEO title and meta description
 * (metafields `global.title_tag` / `global.description_tag`), one section, one link or one
 * image's alt text inside its body HTML (`descriptionHtml` / `body`), and the alt text of a
 * product's media image.
 *
 * Safety rules:
 * - a URL maps to an object only when exactly one object has exactly that handle (and, for an
 *   article, that blog); anything else is unmapped, so the change is the owner's to make;
 * - a URL under a locale prefix (`/fr/…`, `/en-ca/…`) is never mapped: the SEO metafields hold
 *   the primary-locale text, so a proposal made from a translated page would overwrite the
 *   store's main title with another language, and a translated handle can be another object's
 *   own handle;
 * - the numeric id is what is stored and written to, so a later handle change can't point an
 *   approved item at another object;
 * - reads are the Admin API's value (`null` = no metafield), never the rendered page;
 * - a value is never written lossily: if the sanitizer would have to change it, it is refused;
 * - a write compares what Shopify says it stored with what was sent; on a difference the old
 *   value is written back once and the write fails;
 * - a body edit reads the body again in the same call and splices the one change into that fresh
 *   copy (`content.ts`: source offsets, never re-serialised), so everything else, including an
 *   edit the owner made a moment ago, is sent back byte for byte. A change whose place isn't
 *   there exactly once writes nothing. The Admin API has no conditional update, so an owner's
 *   save that lands between that read and HUI's update (one request apart) is overwritten;
 * - a product image that is in the description exactly once is changed there; otherwise it is
 *   a media file only when exactly one of the product's media has that file name; none,
 *   several, or a media list too long to see whole is never guessed at;
 * - HUI never deletes store content. `metafieldsDelete` only removes HUI's own SEO field value,
 *   which is how an undo restores "nothing set"; `fileUpdate` carries an id and alt text only.
 *   Unpublishing an article HUI published hides it (and moves its handle aside) by the id HUI
 *   stored for it; it is never deleted, and no other article is touched.
 *
 * Blog articles (an approved HUI article): `categoryOptions` lists the store's blogs,
 * `createPost` creates the article in the chosen (or first) blog, `findPostBySlug` finds one an
 * earlier attempt created, `postStatus` reads its visibility and `trashPost` hides it.
 *
 * Each GraphQL document is a named constant; nothing here selects customers, orders or comments.
 */
import * as cheerio from "cheerio";
import type { ChangeTarget, ChangeType } from "@/lib/queue/types";
import { isLocale } from "@/lib/topics/page-kind";
import {
  escapeHtml,
  getImageAlt,
  getLink,
  getSection,
  linkPhrase,
  phraseState,
  removeImageAlt,
  replaceSection,
  setImageAlt,
  unlinkPhrase,
  unwrapLink,
  urlMatches,
} from "./content";
import { linkedForm } from "./html-fields";
import { differentMessage } from "./platform-copy";
import { sanitizePlainText, sanitizeSectionHtml, sanitizeSlug, TEXT_LIMIT } from "./sanitize";
import { userErrorMessage, type ShopifyClient } from "./shopify-client";
import { ConnectorError, type Connector, type NewPost, type ReadResult, type WriteResult } from "./types";
import { normalizeValue } from "./values";

export type ShopifyObjectType = "product" | "collection" | "page" | "article";

export const SHOPIFY_TYPES: ChangeType[] = ["seo_title", "meta_description", "content_edit", "broken_link_fix", "internal_link", "image_alt"];

const OBJECT_TYPES: readonly ShopifyObjectType[] = ["product", "collection", "page", "article"];
const GID_TYPE: Record<ShopifyObjectType, string> = { product: "Product", collection: "Collection", page: "Page", article: "Article" };

/**
 * What HUI can change with these granted scopes: everything in `SHOPIFY_TYPES` once it may write
 * products and content, else nothing. `image_alt` needs no `write_files` here: images inside
 * body HTML are part of the body.
 */
export function shopifyCapabilities(scopes: string[]): ChangeType[] {
  return scopes.includes("write_products") && scopes.includes("write_content") ? [...SHOPIFY_TYPES] : [];
}

export function shopifyGid(objectType: ShopifyObjectType, id: number): string {
  return `gid://shopify/${GID_TYPE[objectType]}/${id}`;
}

const blogGid = (id: number) => `gid://shopify/Blog/${id}`;

/** The numeric id at the end of a Shopify gid; null when it isn't one, or the id isn't a positive safe integer. */
export function gidTail(gid: string): number | null {
  const m = /^gid:\/\/shopify\/[A-Za-z]+\/([1-9]\d*)$/.exec(gid);
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isSafeInteger(id) ? id : null;
}

export interface ShopifyConn {
  shopDomain: string;
  primaryHost: string;
  shopName: string;
  scopes: string[];
  capabilities: ChangeType[];
}

// ------------------------------------------------------------------ documents

export const PRODUCT_BY_HANDLE = `query HuiProductByHandle($handle: String!) {
  productByIdentifier(identifier: { handle: $handle }) { id handle }
}`;

export const COLLECTION_BY_HANDLE = `query HuiCollectionByHandle($handle: String!) {
  collectionByIdentifier(identifier: { handle: $handle }) { id handle }
}`;

export const PAGES_BY_HANDLE = `query HuiPagesByHandle($query: String!) {
  pages(first: 5, query: $query) { nodes { id handle } }
}`;

export const ARTICLES_BY_HANDLE = `query HuiArticlesByHandle($query: String!) {
  articles(first: 10, query: $query) { nodes { id handle blog { handle } } }
}`;

export const PRODUCT_SEO_FIELD = `query HuiProductSeoField($id: ID!, $key: String!) {
  product(id: $id) { id metafield(namespace: "global", key: $key) { value } }
}`;

export const COLLECTION_SEO_FIELD = `query HuiCollectionSeoField($id: ID!, $key: String!) {
  collection(id: $id) { id metafield(namespace: "global", key: $key) { value } }
}`;

export const PAGE_SEO_FIELD = `query HuiPageSeoField($id: ID!, $key: String!) {
  page(id: $id) { id metafield(namespace: "global", key: $key) { value } }
}`;

export const ARTICLE_SEO_FIELD = `query HuiArticleSeoField($id: ID!, $key: String!) {
  article(id: $id) { id metafield(namespace: "global", key: $key) { value } }
}`;

export const METAFIELDS_SET = `mutation HuiMetafieldsSet($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) {
    metafields { namespace key value }
    userErrors { field message }
  }
}`;

export const METAFIELDS_DELETE = `mutation HuiMetafieldsDelete($metafields: [MetafieldIdentifierInput!]!) {
  metafieldsDelete(metafields: $metafields) {
    deletedMetafields { ownerId namespace key }
    userErrors { field message }
  }
}`;

const SEO_FIELD_QUERY: Record<ShopifyObjectType, string> = {
  product: PRODUCT_SEO_FIELD,
  collection: COLLECTION_SEO_FIELD,
  page: PAGE_SEO_FIELD,
  article: ARTICLE_SEO_FIELD,
};

export const PRODUCT_BODY = `query HuiProductBody($id: ID!) {
  product(id: $id) { id descriptionHtml }
}`;

export const COLLECTION_BODY = `query HuiCollectionBody($id: ID!) {
  collection(id: $id) { id descriptionHtml }
}`;

export const PAGE_BODY = `query HuiPageBody($id: ID!) {
  page(id: $id) { id body }
}`;

export const ARTICLE_BODY = `query HuiArticleBody($id: ID!) {
  article(id: $id) { id body }
}`;

export const PRODUCT_BODY_UPDATE = `mutation HuiProductBodyUpdate($product: ProductUpdateInput!) {
  productUpdate(product: $product) {
    product { id descriptionHtml }
    userErrors { field message }
  }
}`;

// In 2026-10 the argument is `collection: CollectionUpdateInput!` (shopify.dev's 2026-10
// reference, checked 2026-12-15). Earlier versions took `input: CollectionInput!`; that form
// is not in this version.
export const COLLECTION_BODY_UPDATE = `mutation HuiCollectionBodyUpdate($collection: CollectionUpdateInput!) {
  collectionUpdate(collection: $collection) {
    collection { id descriptionHtml }
    userErrors { field message }
  }
}`;

export const PAGE_BODY_UPDATE = `mutation HuiPageBodyUpdate($id: ID!, $page: PageUpdateInput!) {
  pageUpdate(id: $id, page: $page) {
    page { id body }
    userErrors { field message }
  }
}`;

export const ARTICLE_BODY_UPDATE = `mutation HuiArticleBodyUpdate($id: ID!, $article: ArticleUpdateInput!) {
  articleUpdate(id: $id, article: $article) {
    article { id body }
    userErrors { field message }
  }
}`;

/** A product's media, first page only: `pageInfo` says when there are more than HUI can see. */
export const PRODUCT_MEDIA = `query HuiProductMedia($id: ID!) {
  product(id: $id) {
    id
    media(first: 50) {
      nodes { id alt ... on MediaImage { image { url } } }
      pageInfo { hasNextPage }
    }
  }
}`;

/** Alt text only: HUI sends `{ id, alt }` and nothing that replaces, renames or detaches a file. */
export const FILE_UPDATE = `mutation HuiFileUpdate($files: [FileUpdateInput!]!) {
  fileUpdate(files: $files) {
    files { id alt }
    userErrors { field message }
  }
}`;

/** The store's blogs, oldest id first: the article picker's choices, and the default blog. */
export const BLOGS = `query HuiBlogs {
  blogs(first: 50, sortKey: ID) { nodes { id title handle } }
}`;

export const ARTICLE_CREATE = `mutation HuiArticleCreate($article: ArticleCreateInput!) {
  articleCreate(article: $article) {
    article { id handle isPublished blog { handle } }
    userErrors { field message }
  }
}`;

/** Articles whose handle starts with the slug (Shopify's `handle:` search); only exact handles are used. */
export const ARTICLES_BY_SLUG = `query HuiArticlesBySlug($query: String!) {
  articles(first: 10, query: $query) { nodes { id handle title createdAt blog { handle } } }
}`;

export const ARTICLE_STATE = `query HuiArticleState($id: ID!) {
  article(id: $id) { id handle isPublished }
}`;

/** Hides one article: visibility and handle only, no redirect from the old handle. */
export const ARTICLE_HIDE = `mutation HuiArticleHide($id: ID!, $article: ArticleUpdateInput!) {
  articleUpdate(id: $id, article: $article) {
    article { id handle isPublished }
    userErrors { field message }
  }
}`;

type BodyField = "descriptionHtml" | "body";

/** Where each object keeps its body HTML, and how its update mutation takes the id and the body. */
const BODY: Record<ShopifyObjectType, { field: BodyField; query: string; mutation: string; payload: string; variables: (id: string, html: string) => Record<string, unknown> }> = {
  product: {
    field: "descriptionHtml",
    query: PRODUCT_BODY,
    mutation: PRODUCT_BODY_UPDATE,
    payload: "productUpdate",
    variables: (id, descriptionHtml) => ({ product: { id, descriptionHtml } }),
  },
  collection: {
    field: "descriptionHtml",
    query: COLLECTION_BODY,
    mutation: COLLECTION_BODY_UPDATE,
    payload: "collectionUpdate",
    variables: (id, descriptionHtml) => ({ collection: { id, descriptionHtml } }),
  },
  page: { field: "body", query: PAGE_BODY, mutation: PAGE_BODY_UPDATE, payload: "pageUpdate", variables: (id, body) => ({ id, page: { body } }) },
  article: { field: "body", query: ARTICLE_BODY, mutation: ARTICLE_BODY_UPDATE, payload: "articleUpdate", variables: (id, body) => ({ id, article: { body } }) },
};

// ------------------------------------------------------------------ copy

const SEO_NAMESPACE = "global";
const SEO_KEY = { seo_title: "title_tag", meta_description: "description_tag" } as const;
type SeoType = keyof typeof SEO_KEY;
const isSeoType = (type: ChangeType): type is SeoType => type === "seo_title" || type === "meta_description";
/** Changes to one place inside the body HTML. */
type BodyType = "content_edit" | "broken_link_fix" | "internal_link";
const isBodyType = (type: ChangeType): type is BodyType => type === "content_edit" || type === "broken_link_fix" || type === "internal_link";

const OTHER_HOST = "This address isn't on the connected Shopify store.";
const UNMAPPED = "This page isn't matched to a Shopify product, collection, page or blog post.";
const GONE = "This page no longer exists in Shopify.";
const CANT_READ = "HUI can't read this on this Shopify store.";
const CANT_WRITE = "HUI can't make this change on this Shopify store.";
const UNEXPECTED = "Shopify sent a reply HUI didn't expect.";
const DIFFERENT = differentMessage("shopify").replace(/\.$/, "");
const RESTORED = `${DIFFERENT}, so HUI put the old value back.`;
const NOT_RESTORED = `${DIFFERENT}, and HUI could not put the old value back.`;
/** An empty body value would delete a section, a link or a phrase: never sent. */
const EMPTY_VALUE = "HUI won't make this part of the page empty.";
/** Decided from the stored scopes before any request, so no HTTP status is quoted. */
const NO_FILE_SCOPE =
  "HUI doesn't have permission to change this store's image files. Open HUI from Apps in your Shopify admin to update its permissions, then Refresh this item.";
const UNSAFE = "HUI won't write this value because it would have to change it to make it safe.";
const PART_NOT_FOUND = "HUI couldn't find that part of the page in Shopify any more.";
const IMAGE_NOT_FOUND = "HUI couldn't find that image in Shopify.";
const SECTION_NOT_FOUND = "HUI couldn't find that section exactly once in Shopify.";
const SECTION_EMPTY = "This section is empty, so HUI can't change it.";
const SECTION_HOLDS_MEDIA = "This section holds an image, a table or an embed, so HUI won't replace it.";
/** What a rewritten section can't carry (the sanitizer drops them): a section holding one is left alone. */
const NOT_REWRITABLE = /<(img|picture|figure|table|iframe|video|audio|embed|object|svg|form|script|style)\b/i;
const LINK_NOT_FOUND = "HUI couldn't find that link exactly once in Shopify.";
const PHRASE_NOT_FOUND = "HUI couldn't find that phrase in Shopify.";
const NO_BLOG = "This store has no blog yet. Add one in Shopify under Content → Blog posts.";
const UNSAFE_ARTICLE = "HUI won't publish this title or slug because it would have to change it. Edit the article, then approve it again.";
/** Shopify's limit on an article title. */
const ARTICLE_TITLE_MAX = 255;

/**
 * Read failures that mean "the store's own content doesn't hold this exactly once": the change is
 * the owner's to make by hand (a manual item). Every other failed read (an unexpected reply, an
 * object that is gone) says nothing about the page, so no item is made from it.
 */
const NOT_FOUND_REASONS: readonly string[] = [IMAGE_NOT_FOUND, SECTION_NOT_FOUND, LINK_NOT_FOUND, PHRASE_NOT_FOUND];
export const isShopifyNotFound = (reason: string): boolean => NOT_FOUND_REASONS.includes(reason);

const SHOPIFY_CDN_HOST = "cdn.shopify.com";

/** Collection handles Shopify keeps for itself: every product, and the vendor and type listings. */
const RESERVED_COLLECTIONS = new Set(["all", "vendors", "types"]);
/**
 * A handle HUI will look up: letters, digits, `-` and `_` only. Anything else (a space, a quote,
 * a colon) can't be a handle and would change the meaning of a `handle:<h>` search.
 */
const HANDLE_RE = /^[\p{L}\p{N}\p{M}_-]{1,255}$/u;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const bareHost = (host: string) => host.toLowerCase().replace(/^www\./, "");
const empty = (v: string | null): v is null => v === null || v.trim() === "";
const sameLines = (a: string, b: string) => a.replace(/\r\n?/g, "\n") === b.replace(/\r\n?/g, "\n");
const failed = (reason: string): ReadResult => ({ ok: false, reason, transient: false });

/**
 * A put-back that failed. Still `authFailed` when the failure was Shopify rejecting HUI's token,
 * so the caller marks the connection broken instead of losing that in a copy-only error.
 */
const notRestored = (err: unknown, liveValue: string | null | undefined): ConnectorError =>
  new ConnectorError(NOT_RESTORED, {
    ...(liveValue === undefined ? {} : { liveValue }),
    authFailed: err instanceof ConnectorError && err.authFailed,
  });

/** An http(s) URL; a protocol-relative address (`//host/…`) is read as https. Null when it isn't one. */
function httpUrl(raw: string): URL | null {
  const text = raw.trim();
  try {
    const url = new URL(text.startsWith("//") ? `https:${text}` : text);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * What names a file on Shopify's CDN: its folder and file name (`files/bear.jpg`), without the
 * query string and without a `_<w>x<h>` / `_<w>x` size suffix, plus the store's own path when the
 * address is on `cdn.shopify.com` (`/s/files/1/0001/0002/`). The same file is also served under
 * `/cdn/shop/` on the store's domain, where no store path shows. Null for any other address.
 */
function shopifyImageKey(raw: string): { store: string | null; file: string; exact: string } | null {
  const url = httpUrl(raw);
  if (!url) return null;
  const onCdn = url.hostname.toLowerCase() === SHOPIFY_CDN_HOST;
  const m = onCdn
    ? /^(\/s\/files\/(?:\d+\/)+)((?:files|products)\/[^/]+)$/.exec(url.pathname)
    : /^(\/cdn\/shop\/)((?:files|products)\/[^/]+)$/.exec(url.pathname);
  if (!m) return null;
  let file: string;
  try {
    file = decodeURIComponent(m[2]);
  } catch {
    return null;
  }
  return { store: onCdn ? m[1] : null, file: file.replace(/_\d+x\d*(?=\.[^./]+$)/, ""), exact: file };
}

/** How two addresses name one CDN image: the very same file name, the same file at another size, or not the same. */
function imageMatch(a: string, b: string): "exact" | "resized" | null {
  const x = shopifyImageKey(a);
  const y = shopifyImageKey(b);
  if (!x || !y || x.file !== y.file) return null;
  if (x.store !== null && y.store !== null && x.store !== y.store) return null;
  return x.exact === y.exact ? "exact" : "resized";
}

/**
 * Whether two addresses are the same image file on Shopify's CDN: the same folder and file name
 * after dropping the query string (`?v=…&width=…`) and a size suffix (`bear_800x.jpg`,
 * `bear_800x600.jpg`). Two `cdn.shopify.com` addresses must also be the same store's. An address
 * that isn't a Shopify CDN image is never the same as anything.
 */
export function sameShopifyImage(a: string, b: string): boolean {
  return imageMatch(a, b) !== null;
}

/** The path's segments, percent-decoded; null when one can't be decoded. */
function segmentsOf(pathname: string): string[] | null {
  try {
    return pathname.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
}

type Lookup =
  | { objectType: "product" | "collection" | "page"; handle: string }
  | { objectType: "article"; handle: string; blog: string };

/**
 * Which object a storefront path names (spec §6); null for every path that isn't exactly one of
 * the four shapes, and for every path under a locale prefix (a translation is not the object's
 * primary-locale page).
 */
function lookupFor(segs: string[]): Lookup | null {
  if (segs.length > 0 && isLocale(segs[0])) return null;
  if (!segs.every((s) => HANDLE_RE.test(s))) return null;
  const [first, a, b, c] = segs;
  if (first === "products" && segs.length === 2) return { objectType: "product", handle: a };
  if (first === "collections" && segs.length === 4 && b === "products") return { objectType: "product", handle: c };
  if (first === "collections" && segs.length === 2 && !RESERVED_COLLECTIONS.has(a.toLowerCase())) return { objectType: "collection", handle: a };
  if (first === "pages" && segs.length === 2) return { objectType: "page", handle: a };
  if (first === "blogs" && segs.length === 3) return { objectType: "article", handle: b, blog: a };
  return null;
}

export function shopifyConnector(conn: ShopifyConn, client: ShopifyClient): Connector {
  const primaryHost = bareHost(conn.primaryHost);
  const shopDomain = conn.shopDomain.toLowerCase();

  function supports(type: ChangeType, target?: ChangeTarget): boolean {
    if (!conn.capabilities.includes(type)) return false;
    if (target === undefined) return true;
    return (OBJECT_TYPES as readonly (string | null)[]).includes(target.objectType) && target.objectId !== null;
  }

  /** The gid a target points at; null when it isn't a Shopify object with a usable id. */
  function ownerOf(t: ChangeTarget): { objectType: ShopifyObjectType; gid: string } | null {
    const objectType = OBJECT_TYPES.find((o) => o === t.objectType);
    if (!objectType || t.objectId === null || !Number.isSafeInteger(t.objectId) || t.objectId <= 0) return null;
    return { objectType, gid: shopifyGid(objectType, t.objectId) };
  }

  // -------------------------------------------------------------- resolve

  /** Ids of the objects of `lookup`'s type whose handle (and blog) is exactly the one asked for. */
  async function exactMatches(lookup: Lookup): Promise<string[]> {
    const node = (v: unknown): string[] =>
      isRecord(v) && typeof v.id === "string" && v.handle === lookup.handle ? [v.id] : [];
    const nodes = (v: unknown): unknown[] => (isRecord(v) && Array.isArray(v.nodes) ? v.nodes : []);

    if (lookup.objectType === "article") {
      // The same handle can exist in several blogs: only the one in the URL's blog counts.
      const { blog } = lookup;
      const data = await client.query<{ articles?: unknown }>(ARTICLES_BY_HANDLE, { query: `handle:${lookup.handle}` });
      return nodes(data.articles)
        .filter((n) => isRecord(n) && isRecord(n.blog) && n.blog.handle === blog)
        .flatMap(node);
    }
    if (lookup.objectType === "product") {
      const data = await client.query<{ productByIdentifier?: unknown }>(PRODUCT_BY_HANDLE, { handle: lookup.handle });
      return node(data.productByIdentifier);
    }
    if (lookup.objectType === "collection") {
      const data = await client.query<{ collectionByIdentifier?: unknown }>(COLLECTION_BY_HANDLE, { handle: lookup.handle });
      return node(data.collectionByIdentifier);
    }
    const data = await client.query<{ pages?: unknown }>(PAGES_BY_HANDLE, { query: `handle:${lookup.handle}` });
    return nodes(data.pages).flatMap(node);
  }

  async function resolve(url: string): Promise<ChangeTarget> {
    const unmapped: ChangeTarget = { url, objectType: null, objectId: null };
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new ConnectorError(OTHER_HOST);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new ConnectorError(OTHER_HOST);
    const host = parsed.hostname.toLowerCase();
    // The primary host, its www twin, or the store's own myshopify host; nothing else.
    if (bareHost(host) !== primaryHost && host !== shopDomain) throw new ConnectorError(OTHER_HOST);
    // With a query string it is another address (a variant, a filter, a preview).
    if (parsed.search !== "") return unmapped;

    const segments = segmentsOf(parsed.pathname);
    const lookup = segments && lookupFor(segments);
    if (!lookup) return unmapped;

    const ids = await exactMatches(lookup);
    if (ids.length !== 1) return unmapped;
    const objectId = gidTail(ids[0]);
    // The id must be of the type the path named: a reply about another kind of object is not used.
    if (objectId === null || ids[0] !== shopifyGid(lookup.objectType, objectId)) return unmapped;
    return { url, objectType: lookup.objectType, objectId };
  }

  // -------------------------------------------------------------- SEO fields

  async function readSeoField(type: SeoType, owner: { objectType: ShopifyObjectType; gid: string }): Promise<ReadResult> {
    const data = await client.query<Record<string, unknown>>(SEO_FIELD_QUERY[owner.objectType], { id: owner.gid, key: SEO_KEY[type] });
    const object = data[owner.objectType];
    if (object === null) return { ok: false, reason: GONE, transient: false };
    if (!isRecord(object) || object.id !== owner.gid) throw new ConnectorError(UNEXPECTED);
    const metafield = object.metafield;
    if (metafield === null) return { ok: true, value: null };
    if (!isRecord(metafield) || typeof metafield.value !== "string") throw new ConnectorError(UNEXPECTED);
    return { ok: true, value: metafield.value };
  }

  function refuseUserErrors(payload: unknown): asserts payload is Record<string, unknown> {
    if (!isRecord(payload) || !Array.isArray(payload.userErrors)) throw new ConnectorError(UNEXPECTED);
    const message = userErrorMessage(payload.userErrors as { message?: unknown }[]);
    if (message !== null) throw new ConnectorError(message);
  }

  async function clearSeoField(ownerId: string, key: string): Promise<void> {
    const data = await client.query<{ metafieldsDelete?: unknown }>(METAFIELDS_DELETE, {
      metafields: [{ ownerId, namespace: SEO_NAMESPACE, key }],
    });
    refuseUserErrors(data.metafieldsDelete);
  }

  /** Sends `value` and returns what Shopify says it stored. */
  async function setSeoField(ownerId: string, key: string, value: string): Promise<string> {
    const data = await client.query<{ metafieldsSet?: unknown }>(METAFIELDS_SET, {
      metafields: [{ ownerId, namespace: SEO_NAMESPACE, key, type: "single_line_text_field", value }],
    });
    const payload = data.metafieldsSet;
    refuseUserErrors(payload);
    const stored = (Array.isArray(payload.metafields) ? payload.metafields : []).find(
      (m): m is { value: string } => isRecord(m) && m.namespace === SEO_NAMESPACE && m.key === key && typeof m.value === "string",
    );
    // No userError and no metafield back: nothing says the value was stored.
    if (!stored) throw new ConnectorError(UNEXPECTED);
    return stored.value;
  }

  async function writeSeoField(type: SeoType, owner: { objectType: ShopifyObjectType; gid: string }, value: string | null): Promise<void> {
    const key = SEO_KEY[type];
    if (empty(value)) return clearSeoField(owner.gid, key);
    const clean = sanitizePlainText(value, TEXT_LIMIT[type]);
    if (clean === null || normalizeValue(type, clean) !== normalizeValue(type, value)) throw new ConnectorError(UNSAFE);
    // The value from before, read in this call, is what goes back if Shopify stores something else.
    const before = await readSeoField(type, owner);
    if (!before.ok) throw new ConnectorError(before.reason, { transient: before.transient });
    const stored = await setSeoField(owner.gid, key, clean);
    if (normalizeValue(type, stored) === normalizeValue(type, clean)) return;
    try {
      // One attempt, with the old value exactly as it was read.
      if (empty(before.value)) await clearSeoField(owner.gid, key);
      else if (normalizeValue(type, await setSeoField(owner.gid, key, before.value)) !== normalizeValue(type, before.value)) {
        throw new ConnectorError(UNEXPECTED);
      }
    } catch (err) {
      throw notRestored(err, stored);
    }
    throw new ConnectorError(RESTORED, { liveValue: before.value });
  }

  // -------------------------------------------------------------- body HTML

  type Owner = { objectType: ShopifyObjectType; gid: string };

  /** The object's body HTML as the Admin API holds it; null when the object is gone. */
  async function readBody(owner: Owner): Promise<string | null> {
    const spec = BODY[owner.objectType];
    const data = await client.query<Record<string, unknown>>(spec.query, { id: owner.gid });
    const object = data[owner.objectType];
    if (object === null) return null;
    if (!isRecord(object) || object.id !== owner.gid) throw new ConnectorError(UNEXPECTED);
    const html = object[spec.field];
    if (typeof html !== "string") throw new ConnectorError(UNEXPECTED);
    return html;
  }

  /** Sends the whole body and returns what Shopify says it stored. */
  async function saveBody(owner: Owner, html: string): Promise<string> {
    const spec = BODY[owner.objectType];
    const data = await client.query<Record<string, unknown>>(spec.mutation, spec.variables(owner.gid, html));
    const payload = data[spec.payload];
    refuseUserErrors(payload);
    const object = payload[owner.objectType];
    // No userError and no body back: nothing says the body was stored.
    if (!isRecord(object) || object.id !== owner.gid || typeof object[spec.field] !== "string") throw new ConnectorError(UNEXPECTED);
    return object[spec.field] as string;
  }

  /**
   * Writes `next` in place of `before` (the body read in this call). Shopify's reply must be the
   * body as sent (line endings aside); if it isn't, `before` is sent once more and the write
   * fails either way. `valueIn` reads this change's value out of a body, for the error.
   */
  async function replaceBody(owner: Owner, before: string, next: string, valueIn: (html: string) => ReadResult): Promise<void> {
    if (next === before) return;
    const stored = await saveBody(owner, next);
    if (sameLines(stored, next)) return;
    let live = stored;
    let back = false;
    let restoreError: unknown = null;
    try {
      live = await saveBody(owner, before);
      back = sameLines(live, before);
    } catch (err) {
      // `live` stays what the first write stored.
      restoreError = err;
    }
    const value = valueIn(live);
    if (back) throw new ConnectorError(RESTORED, value.ok ? { liveValue: value.value } : {});
    throw notRestored(restoreError, value.ok ? value.value : undefined);
  }

  /** Relative addresses in a body are read against the page's own URL. */
  const baseOf = (t: ChangeTarget): string | undefined => (httpUrl(t.url) ? t.url : undefined);

  /** How many links in the body point at `href`. */
  function linkCount(html: string, href: string, base: string | undefined): number {
    const $ = cheerio.load(html, null, false);
    return $("a[href]")
      .toArray()
      .filter((el) => urlMatches($(el).attr("href") ?? "", href, base)).length;
  }

  /** A link HUI may add: a path on this store, or an address on one of its own hosts. */
  function isInternal(href: string): boolean {
    if (/^\/(?![/\\])/.test(href)) return true;
    if (!/^https?:\/\//i.test(href)) return false;
    const url = httpUrl(href);
    if (!url || url.username !== "" || url.password !== "") return false;
    const host = url.hostname.toLowerCase();
    return bareHost(host) === primaryHost || host === shopDomain;
  }

  /** The change's current value in `html`. Same value shapes as the WordPress connector. */
  function bodyValue(type: BodyType, t: ChangeTarget, html: string): ReadResult {
    const base = baseOf(t);
    if (type === "content_edit") {
      if (!t.sectionHeading) return failed(SECTION_NOT_FOUND);
      const section = getSection(html, t.sectionHeading);
      if (section === null) return failed(SECTION_NOT_FOUND);
      // HUI can't write an empty section back, so it must never change one: no undo, no apply.
      if (section === "") return failed(SECTION_EMPTY);
      return { ok: true, value: section };
    }
    if (type === "broken_link_fix") {
      if (!t.linkHref) return failed(LINK_NOT_FOUND);
      const link = getLink(html, t.linkHref, base);
      if (link) return { ok: true, value: linkedForm(link.text, t.linkHref) };
      // Fixed only when no link to it is left and its text is there once as plain text.
      if (t.anchorText && linkCount(html, t.linkHref, base) === 0 && phraseState(html, t.anchorText, t.linkHref, base).unlinked === 1) {
        return { ok: true, value: t.anchorText };
      }
      return failed(LINK_NOT_FOUND);
    }
    if (!t.anchorText || !t.linkTo) return failed(PHRASE_NOT_FOUND);
    const state = phraseState(html, t.anchorText, t.linkTo, base);
    if (state.linked > 0) return { ok: true, value: linkedForm(t.anchorText, t.linkTo) };
    if (state.unlinked > 0) return { ok: true, value: t.anchorText };
    return failed(PHRASE_NOT_FOUND);
  }

  /** The body with the one change made; null when its place isn't there exactly once. */
  function editBody(type: BodyType, t: ChangeTarget, html: string, value: string | null): string | null {
    if (empty(value)) return null;
    const base = baseOf(t);
    if (type === "content_edit") {
      if (!t.sectionHeading) return null;
      // HTML the allowlist sanitizer would have to change is refused, never written lossily.
      if (normalizeValue(type, sanitizeSectionHtml(value)) !== normalizeValue(type, value)) throw new ConnectorError(UNSAFE);
      // Replacing the section would delete what it holds beyond text: HUI never deletes store content.
      if (NOT_REWRITABLE.test(getSection(html, t.sectionHeading) ?? "")) throw new ConnectorError(SECTION_HOLDS_MEDIA);
      return replaceSection(html, t.sectionHeading, value);
    }
    if (type === "broken_link_fix") {
      if (!t.linkHref) return null;
      const link = getLink(html, t.linkHref, base);
      // Fix: the proposed value is the link's own text, left in place without the link.
      if (link) return normalizeValue(type, value) === normalizeValue(type, link.text) ? unwrapLink(html, t.linkHref, base) : null;
      // Undo: the stored value is the linked form of the same text.
      if (t.anchorText && linkCount(html, t.linkHref, base) === 0 && value === linkedForm(t.anchorText, t.linkHref)) {
        return linkPhrase(html, t.anchorText, t.linkHref);
      }
      return null;
    }
    if (!t.anchorText || !t.linkTo) return null;
    if (value === linkedForm(t.anchorText, t.linkTo)) return isInternal(t.linkTo) ? linkPhrase(html, t.anchorText, t.linkTo) : null;
    if (normalizeValue(type, value) === normalizeValue(type, t.anchorText)) return unlinkPhrase(html, t.anchorText, t.linkTo, base);
    return null;
  }

  async function writeBody(type: BodyType, owner: Owner, t: ChangeTarget, value: string | null): Promise<void> {
    // The fresh copy, read in this call: the change is spliced into it and nothing else moves.
    if (empty(value)) throw new ConnectorError(EMPTY_VALUE);
    const before = await readBody(owner);
    if (before === null) throw new ConnectorError(GONE);
    const next = editBody(type, t, before, value);
    if (next === null) throw new ConnectorError(PART_NOT_FOUND);
    await replaceBody(owner, before, next, (html) => bodyValue(type, t, html));
  }

  // -------------------------------------------------------------- image alt

  type ImageSpot =
    | { where: "media"; id: string; alt: string | null }
    | { where: "body"; html: string; alt: string | null }
    | { where: "nowhere" }
    | { where: "gone" };

  /** An image address a product's media can be matched from: Shopify's CDN, or one of this store's own hosts. */
  function servedByThisStore(src: string): boolean {
    const host = httpUrl(src)?.hostname.toLowerCase();
    return host !== undefined && (host === SHOPIFY_CDN_HOST || bareHost(host) === primaryHost || host === shopDomain);
  }

  /**
   * A product's media images with the file name of `src`. `"gone"` when the product no longer
   * exists; null when its media list is longer than HUI reads (a match could be out of sight, so
   * none is trusted).
   */
  async function mediaMatches(owner: Owner, src: string): Promise<{ id: string; alt: string | null }[] | null | "gone"> {
    const data = await client.query<{ product?: unknown }>(PRODUCT_MEDIA, { id: owner.gid });
    if (data.product === null) return "gone";
    const media = isRecord(data.product) && data.product.id === owner.gid ? data.product.media : null;
    if (!isRecord(media) || !Array.isArray(media.nodes) || !isRecord(media.pageInfo) || typeof media.pageInfo.hasNextPage !== "boolean") {
      throw new ConnectorError(UNEXPECTED);
    }
    if (media.pageInfo.hasNextPage) return null;
    if (!servedByThisStore(src)) return [];
    const found = media.nodes.flatMap((n) => {
      if (!isRecord(n) || typeof n.id !== "string" || !n.id.startsWith("gid://shopify/MediaImage/")) return [];
      if (!isRecord(n.image) || typeof n.image.url !== "string") return [];
      const match = imageMatch(src, n.image.url);
      return match ? [{ id: n.id, alt: typeof n.alt === "string" && n.alt !== "" ? n.alt : null, match }] : [];
    });
    // A file whose own name ends in a size (`banner_1024x1024.jpg`) is that file, not a resized
    // `banner.jpg`: an exact name wins over any resized match.
    const exact = found.filter((f) => f.match === "exact");
    return (exact.length > 0 ? exact : found).map(({ id, alt }) => ({ id, alt }));
  }

  /**
   * Where the target's image is: the one `<img>` with that address in the body (a product's
   * description included), else, for a product, its one media image with that file name.
   * Anything not found exactly once is nowhere.
   */
  async function locateImage(owner: Owner, t: ChangeTarget): Promise<ImageSpot> {
    if (!t.imageSrc) return { where: "nowhere" };
    const html = await readBody(owner);
    if (html === null) return { where: "gone" };
    const img = getImageAlt(html, t.imageSrc, baseOf(t));
    if (img) return { where: "body", html, alt: img.alt };
    if (owner.objectType !== "product") return { where: "nowhere" };
    const matches = await mediaMatches(owner, t.imageSrc);
    if (matches === "gone") return { where: "gone" };
    return matches !== null && matches.length === 1 ? { where: "media", ...matches[0] } : { where: "nowhere" };
  }

  async function readAlt(owner: Owner, t: ChangeTarget): Promise<ReadResult> {
    const spot = await locateImage(owner, t);
    if (spot.where === "gone") return failed(GONE);
    if (spot.where === "nowhere") return failed(IMAGE_NOT_FOUND);
    return { ok: true, value: spot.alt };
  }

  /** Sends the alt text of one media file and returns what Shopify says it stored (`""` = none). */
  async function setMediaAlt(id: string, alt: string): Promise<string> {
    const data = await client.query<{ fileUpdate?: unknown }>(FILE_UPDATE, { files: [{ id, alt }] });
    const payload = data.fileUpdate;
    refuseUserErrors(payload);
    const file = (Array.isArray(payload.files) ? payload.files : []).find((f) => isRecord(f) && f.id === id);
    if (!isRecord(file) || (file.alt !== null && typeof file.alt !== "string")) throw new ConnectorError(UNEXPECTED);
    return file.alt ?? "";
  }

  async function writeAlt(owner: Owner, t: ChangeTarget, value: string | null): Promise<void> {
    let alt = "";
    if (!empty(value)) {
      const clean = sanitizePlainText(value, TEXT_LIMIT.image_alt);
      if (clean === null || normalizeValue("image_alt", clean) !== normalizeValue("image_alt", value)) throw new ConnectorError(UNSAFE);
      alt = clean;
    }
    const sameAlt = (a: string | null, b: string | null) => normalizeValue("image_alt", a) === normalizeValue("image_alt", b);
    // Found again in this call, so the write goes to what is there now.
    const spot = await locateImage(owner, t);
    if (spot.where === "gone") throw new ConnectorError(GONE);
    if (spot.where === "nowhere" || !t.imageSrc) throw new ConnectorError(IMAGE_NOT_FOUND);

    if (spot.where === "body") {
      // null: back to no alt attribute at all (an undo); "" keeps a deliberate empty alt.
      const base = baseOf(t);
      const src = t.imageSrc;
      const next = value === null ? removeImageAlt(spot.html, src, base) : setImageAlt(spot.html, src, alt, base);
      if (next === null) throw new ConnectorError(IMAGE_NOT_FOUND);
      return replaceBody(owner, spot.html, next, (html) => {
        const img = getImageAlt(html, src, base);
        return img ? { ok: true, value: img.alt } : failed(IMAGE_NOT_FOUND);
      });
    }

    // A media file is changed with `fileUpdate`, which needs `write_files`: without it the change fails, plainly.
    if (!conn.scopes.includes("write_files")) throw new ConnectorError(NO_FILE_SCOPE);
    if (sameAlt(spot.alt, alt)) return;
    const stored = await setMediaAlt(spot.id, alt);
    if (sameAlt(stored, alt)) return;
    let back = false;
    let restoreError: unknown = null;
    try {
      // One attempt, with the old alt text as it was read.
      back = sameAlt(await setMediaAlt(spot.id, spot.alt ?? ""), spot.alt);
    } catch (err) {
      restoreError = err;
    }
    if (back) throw new ConnectorError(RESTORED, { liveValue: spot.alt });
    throw notRestored(restoreError, stored === "" ? null : stored);
  }

  // -------------------------------------------------------------- read / write

  async function read(type: ChangeType, target: ChangeTarget): Promise<ReadResult> {
    if (!supports(type) || !(isSeoType(type) || isBodyType(type) || type === "image_alt")) return failed(CANT_READ);
    const owner = supports(type, target) ? ownerOf(target) : null;
    if (!owner) return failed(UNMAPPED);
    try {
      if (isSeoType(type)) return await readSeoField(type, owner);
      if (type === "image_alt") return await readAlt(owner, target);
      const html = await readBody(owner);
      return html === null ? failed(GONE) : bodyValue(type, target, html);
    } catch (err) {
      // A rejected token is the caller's to act on (mark the connection); everything else is a failed read.
      if (err instanceof ConnectorError && !err.authFailed) {
        return { ok: false, reason: err.message, transient: err.transient };
      }
      throw err;
    }
  }

  async function write(type: ChangeType, target: ChangeTarget, value: string | null): Promise<WriteResult | void> {
    if (!supports(type)) throw new ConnectorError(CANT_WRITE);
    const owner = supports(type, target) ? ownerOf(target) : null;
    if (!owner) throw new ConnectorError(UNMAPPED);
    if (isSeoType(type)) return writeSeoField(type, owner, value);
    if (isBodyType(type)) return writeBody(type, owner, target, value);
    if (type === "image_alt") return writeAlt(owner, target, value);
    throw new ConnectorError(CANT_WRITE);
  }

  // -------------------------------------------------------------- blog articles

  /** `https://<primary host>/blogs/<blog>/<article>`, from the handles Shopify gave. */
  const articleLink = (blog: string, handle: string) =>
    `https://${conn.primaryHost.toLowerCase()}/blogs/${encodeURIComponent(blog)}/${encodeURIComponent(handle)}`;

  const articleId = (id: number): string => {
    if (!Number.isSafeInteger(id) || id <= 0) throw new ConnectorError(UNMAPPED);
    return shopifyGid("article", id);
  };

  async function blogs(): Promise<{ id: number; gid: string; title: string; handle: string }[]> {
    const data = await client.query<{ blogs?: unknown }>(BLOGS);
    if (!isRecord(data.blogs) || !Array.isArray(data.blogs.nodes)) throw new ConnectorError(UNEXPECTED);
    return data.blogs.nodes.flatMap((n) => {
      if (!isRecord(n) || typeof n.id !== "string" || typeof n.title !== "string" || typeof n.handle !== "string") return [];
      const id = gidTail(n.id);
      return id !== null && n.id === blogGid(id) ? [{ id, gid: n.id, title: n.title, handle: n.handle }] : [];
    });
  }

  async function categoryOptions(): Promise<{ id: number; name: string }[]> {
    return (await blogs()).map((b) => ({ id: b.id, name: b.title }));
  }

  async function createPost(input: NewPost): Promise<{ id: number; link: string; status?: string }> {
    // Sent as stored, or not at all: a publish later finds this article again by exact title and handle.
    if (sanitizePlainText(input.title, ARTICLE_TITLE_MAX) !== input.title || sanitizeSlug(input.slug) !== input.slug) {
      throw new ConnectorError(UNSAFE_ARTICLE);
    }
    let blogId: string;
    if (input.categoryId !== null) {
      if (!Number.isSafeInteger(input.categoryId) || input.categoryId <= 0) throw new ConnectorError(UNEXPECTED);
      blogId = blogGid(input.categoryId);
    } else {
      const first = (await blogs())[0];
      if (!first) throw new ConnectorError(NO_BLOG);
      blogId = first.gid;
    }
    const data = await client.query<{ articleCreate?: unknown }>(ARTICLE_CREATE, {
      article: {
        blogId,
        title: input.title,
        body: input.html,
        handle: input.slug,
        summary: "<p>" + escapeHtml(input.excerpt) + "</p>",
        author: { name: conn.shopName },
        isPublished: input.status === "publish",
      },
    });
    const payload = data.articleCreate;
    refuseUserErrors(payload);
    const article = payload.article;
    if (!isRecord(article) || typeof article.id !== "string" || typeof article.handle !== "string" || typeof article.isPublished !== "boolean") {
      throw new ConnectorError(UNEXPECTED);
    }
    const id = gidTail(article.id);
    const blog = isRecord(article.blog) && typeof article.blog.handle === "string" ? article.blog.handle : null;
    if (id === null || article.id !== shopifyGid("article", id) || blog === null) throw new ConnectorError(UNEXPECTED);
    return { id, link: articleLink(blog, article.handle), status: article.isPublished ? "publish" : "draft" };
  }

  async function findPostBySlug(slug: string): Promise<{ id: number; link: string; title: string; dateGmt: Date | null }[]> {
    // A slug that isn't a handle could change the meaning of the search: nothing can match it.
    if (!HANDLE_RE.test(slug)) return [];
    const data = await client.query<{ articles?: unknown }>(ARTICLES_BY_SLUG, { query: `handle:${slug}` });
    if (!isRecord(data.articles) || !Array.isArray(data.articles.nodes)) throw new ConnectorError(UNEXPECTED);
    return data.articles.nodes.flatMap((n) => {
      if (!isRecord(n) || n.handle !== slug || typeof n.id !== "string" || typeof n.title !== "string") return [];
      if (!isRecord(n.blog) || typeof n.blog.handle !== "string") return [];
      const id = gidTail(n.id);
      if (id === null || n.id !== shopifyGid("article", id)) return [];
      const created = typeof n.createdAt === "string" ? new Date(n.createdAt) : null;
      return [{ id, link: articleLink(n.blog.handle, slug), title: n.title, dateGmt: created && !Number.isNaN(created.getTime()) ? created : null }];
    });
  }

  /** The article's handle and visibility; null when it no longer exists. */
  async function articleState(id: number): Promise<{ gid: string; handle: string; isPublished: boolean } | null> {
    const gid = articleId(id);
    const data = await client.query<{ article?: unknown }>(ARTICLE_STATE, { id: gid });
    if (data.article === null) return null;
    const a = data.article;
    if (!isRecord(a) || a.id !== gid || typeof a.handle !== "string" || typeof a.isPublished !== "boolean") throw new ConnectorError(UNEXPECTED);
    return { gid, handle: a.handle, isPublished: a.isPublished };
  }

  async function postStatus(id: number): Promise<string | null> {
    const state = await articleState(id);
    return state === null ? null : state.isPublished ? "publish" : "draft";
  }

  /**
   * Hides HUI's article and moves its handle to `<handle>-removed-<id>`, so the slug is free for a
   * new publish and the old address stops showing it. Never `articleDelete`: the hidden copy stays
   * for the owner. A handle Shopify refuses fails with its message, once.
   */
  async function trashPost(id: number): Promise<"trashed" | "gone"> {
    const state = await articleState(id);
    if (state === null) return "gone";
    const suffix = `-removed-${id}`;
    // Already hidden by an earlier attempt whose reply was lost.
    if (!state.isPublished && state.handle.endsWith(suffix)) return "trashed";
    const handle = state.handle.endsWith(suffix) ? state.handle : `${state.handle}${suffix}`;
    const data = await client.query<{ articleUpdate?: unknown }>(ARTICLE_HIDE, {
      id: state.gid,
      article: { isPublished: false, handle, redirectNewHandle: false },
    });
    const payload = data.articleUpdate;
    refuseUserErrors(payload);
    const a = payload.article;
    if (!isRecord(a) || a.id !== state.gid || a.isPublished !== false) throw new ConnectorError(UNEXPECTED);
    return "trashed";
  }

  return { platform: "shopify", supports, resolve, read, write, categoryOptions, createPost, findPostBySlug, postStatus, trashPost };
}
