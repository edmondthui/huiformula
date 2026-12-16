/**
 * Shopify connector: maps a storefront URL to a product, collection, page or blog article by
 * handle, and reads and writes its SEO title and meta description (metafields
 * `global.title_tag` / `global.description_tag`) through the Admin GraphQL API.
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
 *   value is written back and the write fails;
 * - HUI never deletes store content. `metafieldsDelete` only removes HUI's own SEO field value,
 *   which is how an undo restores "nothing set".
 *
 * Each GraphQL document is a named constant; nothing here selects customers, orders or comments.
 */
import type { ChangeTarget, ChangeType } from "@/lib/queue/types";
import { isLocale } from "@/lib/topics/page-kind";
import { sanitizePlainText } from "./sanitize";
import { userErrorMessage, type ShopifyClient } from "./shopify-client";
import { ConnectorError, type Connector, type ReadResult, type WriteResult } from "./types";
import { normalizeValue } from "./values";
import { TEXT_LIMIT } from "./wordpress";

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

// ------------------------------------------------------------------ copy

const SEO_NAMESPACE = "global";
const SEO_KEY = { seo_title: "title_tag", meta_description: "description_tag" } as const;
type SeoType = keyof typeof SEO_KEY;
const isSeoType = (type: ChangeType): type is SeoType => type === "seo_title" || type === "meta_description";

const OTHER_HOST = "This address isn't on the connected Shopify store.";
const UNMAPPED = "This page isn't matched to a Shopify product, collection, page or blog post.";
const GONE = "This page no longer exists in Shopify.";
const CANT_READ = "HUI can't read this on this Shopify store.";
const CANT_WRITE = "HUI can't make this change on this Shopify store.";
const UNEXPECTED = "Shopify sent a reply HUI didn't expect.";
const RESTORED = "Shopify saved something different from what HUI sent, so HUI put the old value back.";
const NOT_RESTORED = "Shopify saved something different from what HUI sent, and HUI could not put the old value back.";
const UNSAFE = "HUI won't write this value because it would have to change it to make it safe.";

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
    } catch {
      throw new ConnectorError(NOT_RESTORED, { liveValue: stored });
    }
    throw new ConnectorError(RESTORED, { liveValue: before.value });
  }

  // -------------------------------------------------------------- read / write

  async function read(type: ChangeType, target: ChangeTarget): Promise<ReadResult> {
    if (!supports(type) || !isSeoType(type)) return { ok: false, reason: CANT_READ, transient: false };
    const owner = supports(type, target) ? ownerOf(target) : null;
    if (!owner) return { ok: false, reason: UNMAPPED, transient: false };
    try {
      return await readSeoField(type, owner);
    } catch (err) {
      // A rejected token is the caller's to act on (mark the connection); everything else is a failed read.
      if (err instanceof ConnectorError && !err.authFailed) {
        return { ok: false, reason: err.message, transient: err.transient };
      }
      throw err;
    }
  }

  async function write(type: ChangeType, target: ChangeTarget, value: string | null): Promise<WriteResult | void> {
    if (!supports(type) || !isSeoType(type)) throw new ConnectorError(CANT_WRITE);
    const owner = supports(type, target) ? ownerOf(target) : null;
    if (!owner) throw new ConnectorError(UNMAPPED);
    return writeSeoField(type, owner, value);
  }

  return { platform: "shopify", supports, resolve, read, write };
}
