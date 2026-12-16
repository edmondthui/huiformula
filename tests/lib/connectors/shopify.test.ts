import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  gidTail,
  SHOPIFY_TYPES,
  shopifyCapabilities,
  shopifyConnector,
  shopifyGid,
  type ShopifyConn,
  type ShopifyObjectType,
} from "@/lib/connectors/shopify";
import { shopifyClient } from "@/lib/connectors/shopify-client";
import { authFailedItemMessage } from "@/lib/connectors/platform-copy";
import { ConnectorError, type Connector } from "@/lib/connectors/types";
import { TEXT_LIMIT } from "@/lib/connectors/sanitize";
import type { Db } from "@/lib/db/client";
import { changeItems, connections, shopifyInstallations, sites } from "@/lib/db/schema";
import { applyItem, UNDO_CHANGED_MESSAGE, undoItem } from "@/lib/queue/apply";
import { approveItem, upsertProposal, type ProposalDraft } from "@/lib/queue/items";
import type { ChangeTarget } from "@/lib/queue/types";
import { createTestDb } from "../../helpers/db";
import { fakeShopify, type FakeShopify } from "../../helpers/fake-shopify";

const SHOP = "hui-dev-test.myshopify.com";
const HOST = "snackplush.example";
const SCOPES = ["write_products", "write_content", "write_files"];

let shop: FakeShopify;
let c: Connector;

const conn = (over: Partial<ShopifyConn> = {}): ShopifyConn => ({
  shopDomain: SHOP,
  primaryHost: HOST,
  shopName: "Snack Plush",
  scopes: SCOPES,
  capabilities: shopifyCapabilities(SCOPES),
  ...over,
});

const connector = (over: Partial<ShopifyConn> = {}) =>
  shopifyConnector(
    conn(over),
    shopifyClient({ shopDomain: SHOP, getToken: async () => shop.store.accessToken, fetch: shop.fetch, sleep: async () => undefined }),
  );

const target = (objectType: ShopifyObjectType, objectId: number, path: string): ChangeTarget => ({
  url: `https://${HOST}${path}`,
  objectType,
  objectId,
});

const BEAR = () => target("product", 812, "/products/bear");
const field = (gid: string, key: "title_tag" | "description_tag") => shop.store.objects.get(gid)!.metafields[`global.${key}`];
const operations = () => shop.graphqlCalls().map((call) => call.operation);
const mutations = () => shop.graphqlCalls().filter((call) => /^\s*mutation\b/.test(call.document ?? ""));

async function rejects(p: Promise<unknown>): Promise<ConnectorError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ConnectorError);
    return err as ConnectorError;
  }
  throw new Error("expected a ConnectorError");
}

beforeEach(() => {
  shop = fakeShopify();
  shop.addObject({ type: "product", id: 812, handle: "bear" });
  shop.addObject({ type: "product", id: 813, handle: "bear-xl" });
  shop.addObject({ type: "collection", id: 31, handle: "toys" });
  shop.addObject({ type: "collection", id: 32, handle: "bear" });
  // Shopify's own listings; a store can even hold a collection with one of these handles.
  shop.addObject({ type: "collection", id: 33, handle: "all" });
  shop.addObject({ type: "collection", id: 34, handle: "vendors" });
  shop.addObject({ type: "collection", id: 35, handle: "types" });
  shop.addObject({ type: "page", id: 51, handle: "about" });
  shop.addObject({ type: "page", id: 52, handle: "about-us" });
  shop.addObject({ type: "article", id: 71, handle: "gift-guide", blog: "news" });
  shop.addObject({ type: "article", id: 72, handle: "gift-guide", blog: "recipes" });
  shop.addObject({ type: "article", id: 73, handle: "gift-guide-2026", blog: "news" });
  c = connector();
});

describe("ids and capabilities", () => {
  it("builds and reads back Shopify gids", () => {
    expect(shopifyGid("product", 812)).toBe("gid://shopify/Product/812");
    expect(shopifyGid("collection", 31)).toBe("gid://shopify/Collection/31");
    expect(shopifyGid("page", 51)).toBe("gid://shopify/Page/51");
    expect(shopifyGid("article", 71)).toBe("gid://shopify/Article/71");
    expect(gidTail("gid://shopify/Product/812")).toBe(812);
    expect(gidTail("gid://shopify/Article/9007199254740991")).toBe(9007199254740991);
    for (const bad of ["", "812", "gid://shopify/Product/", "gid://shopify/Product/abc", "gid://shopify/Product/812?x=1", "gid://shopify/Product/0", "gid://shopify/Product/9007199254740993", "gid://other/Product/812"]) {
      expect(gidTail(bad)).toBeNull();
    }
  });

  it("offers every Shopify type only with both write scopes; image_alt needs no file scope", () => {
    expect(SHOPIFY_TYPES).toEqual(["seo_title", "meta_description", "content_edit", "broken_link_fix", "internal_link", "image_alt"]);
    expect(shopifyCapabilities(["write_products", "write_content", "write_files"])).toEqual(SHOPIFY_TYPES);
    expect(shopifyCapabilities(["write_products", "write_content"])).toEqual(SHOPIFY_TYPES);
    expect(shopifyCapabilities(["write_products", "write_files"])).toEqual([]);
    expect(shopifyCapabilities(["write_content", "write_files"])).toEqual([]);
    expect(shopifyCapabilities([])).toEqual([]);
    // A copy, so a caller can't change the list for everyone.
    expect(shopifyCapabilities(SCOPES)).not.toBe(SHOPIFY_TYPES);
  });

  it("supports a type it has the capability for, on one of the four objects with an id", () => {
    expect(c.platform).toBe("shopify");
    expect(c.supports("seo_title")).toBe(true);
    expect(c.supports("faq_section")).toBe(false);
    expect(c.supports("canonical")).toBe(false);
    expect(c.supports("seo_title", BEAR())).toBe(true);
    expect(c.supports("seo_title", target("article", 71, "/blogs/news/gift-guide"))).toBe(true);
    expect(c.supports("seo_title", { url: `https://${HOST}/`, objectType: null, objectId: null })).toBe(false);
    expect(c.supports("seo_title", { url: `https://${HOST}/products/bear`, objectType: "product", objectId: null })).toBe(false);
    expect(c.supports("seo_title", { url: `https://${HOST}/x`, objectType: "post", objectId: 5 })).toBe(false);
    expect(c.supports("seo_title", { url: `https://${HOST}/`, objectType: "site", objectId: null })).toBe(false);
    expect(connector({ capabilities: [] }).supports("seo_title", BEAR())).toBe(false);
  });
});

describe("resolve", () => {
  const unmapped = (url: string): ChangeTarget => ({ url, objectType: null, objectId: null });
  const at = (path: string) => `https://${HOST}${path}`;

  it("Review Focus 5: maps a URL to exactly the object it shows, and to nothing otherwise", async () => {
    const table: [string, ChangeTarget["objectType"], number | null][] = [
      ["/products/bear", "product", 812],
      ["/collections/toys/products/bear", "product", 812],
      // A Markets locale prefix shows a translation, not the primary-locale object HUI writes to.
      ["/fr/products/bear", null, null],
      ["/en-ca/products/bear", null, null],
      ["/fr/collections/toys", null, null],
      ["/fr/pages/about", null, null],
      ["/fr/blogs/news/gift-guide", null, null],
      ["/products/bear/", "product", 812],
      ["/collections/toys", "collection", 31],
      // A collection and a product share the handle "bear": the path decides.
      ["/collections/bear", "collection", 32],
      ["/collections/all", null, null],
      ["/collections/vendors", null, null],
      ["/collections/types", null, null],
      ["/collections/toys/blue", null, null],
      ["/collections/toys/products", null, null],
      ["/collections/toys/products/bear/extra", null, null],
      ["/products/bear/reviews", null, null],
      ["/products/missing", null, null],
      ["/products", null, null],
      ["/pages/about", "page", 51],
      ["/pages/about-us", "page", 52],
      ["/pages/abou", null, null],
      ["/pages/about/team", null, null],
      ["/blogs/news/gift-guide", "article", 71],
      ["/blogs/recipes/gift-guide", "article", 72],
      ["/blogs/news/gift-guide-2026", "article", 73],
      ["/blogs/press/gift-guide", null, null],
      ["/blogs/news/gift-guide/comments", null, null],
      ["/blogs/news/tagged/gifts", null, null],
      ["/blogs/news", null, null],
      ["/", null, null],
      ["/fr", null, null],
      ["/fr/de/products/bear", null, null],
      ["/search", null, null],
      ["/cart", null, null],
      ["/policies/refund-policy", null, null],
    ];
    for (const [path, objectType, objectId] of table) {
      expect(await c.resolve(at(path)), path).toEqual({ url: at(path), objectType, objectId });
    }
  });

  it("a locale-prefixed URL is a manual item, not the primary-locale object", async () => {
    // A translated handle can be another object's own handle: /fr/products/bear-xl must not reach product 813.
    for (const path of ["/fr/products/bear", "/fr/products/bear-xl", "/en-ca/collections/toys/products/bear", "/zh-hans/pages/about", "/pt-br/blogs/news/gift-guide", "/FR/products/bear"]) {
      expect(await c.resolve(at(path)), path).toEqual(unmapped(at(path)));
    }
    for (const host of [SHOP, `www.${HOST}`]) {
      const url = `https://${host}/fr/products/bear`;
      expect(await c.resolve(url), host).toEqual(unmapped(url));
    }
    expect(shop.calls).toHaveLength(0);
    // Without the prefix it is the object itself.
    expect(await c.resolve(at("/products/bear"))).toEqual({ url: at("/products/bear"), objectType: "product", objectId: 812 });
  });

  it("looks a handle up with the lookup the path calls for", async () => {
    await c.resolve(at("/collections/toys/products/bear"));
    await c.resolve(at("/collections/toys"));
    await c.resolve(at("/pages/about"));
    await c.resolve(at("/blogs/recipes/gift-guide"));
    const calls = shop.graphqlCalls();
    expect(calls.map((call) => call.operation)).toEqual(["HuiProductByHandle", "HuiCollectionByHandle", "HuiPagesByHandle", "HuiArticlesByHandle"]);
    expect(calls[0].document).toContain("productByIdentifier(identifier: { handle: $handle })");
    expect(calls[0].variables).toEqual({ handle: "bear" });
    expect(calls[1].document).toContain("collectionByIdentifier(identifier: { handle: $handle })");
    expect(calls[1].variables).toEqual({ handle: "toys" });
    expect(calls[2].document).toContain("pages(first: 5, query: $query)");
    expect(calls[2].variables).toEqual({ query: 'handle:"about"' });
    expect(calls[3].document).toContain("articles(first: 10, query: $query)");
    expect(calls[3].document).toContain("blog { handle }");
    expect(calls[3].variables).toEqual({ query: 'handle:"gift-guide"' });
  });

  it("asks Shopify nothing for a path that can't be an object", async () => {
    for (const path of ["/", "/collections/all", "/collections/toys/blue", "/blogs/news", "/cart", "/products/be%22ar", "/pages/a b", "/pages/a:b", "/products/%E0%A4%A"]) {
      expect(await c.resolve(at(path)), path).toEqual(unmapped(at(path)));
    }
    expect(shop.calls).toHaveLength(0);
  });

  it("prefix siblings never push the exact page or article out of the search", async () => {
    // Added before the exact ones, so a prefix search fills its page with them first.
    for (let i = 0; i < 12; i++) {
      shop.addObject({ type: "page", id: 600 + i, handle: `faq-${i}` });
      shop.addObject({ type: "article", id: 700 + i, handle: `faq-${i}`, blog: "news" });
    }
    shop.addObject({ type: "page", id: 699, handle: "faq" });
    shop.addObject({ type: "article", id: 799, handle: "faq", blog: "news" });
    expect(await c.resolve(`https://${HOST}/pages/faq`)).toEqual({ url: `https://${HOST}/pages/faq`, objectType: "page", objectId: 699 });
    expect(await c.resolve(`https://${HOST}/blogs/news/faq`)).toEqual({ url: `https://${HOST}/blogs/news/faq`, objectType: "article", objectId: 799 });
  });

  it("a URL with a query string is another address: unmapped", async () => {
    expect(await c.resolve(at("/products/bear?variant=4"))).toEqual(unmapped(at("/products/bear?variant=4")));
    expect(shop.calls).toHaveLength(0);
  });

  it("the myshopify host and the www twin map like the primary host", async () => {
    for (const host of [SHOP, `www.${HOST}`, HOST.toUpperCase()]) {
      const url = `https://${host}/products/bear`;
      expect(await c.resolve(url), host).toEqual({ url, objectType: "product", objectId: 812 });
    }
    const www = connector({ primaryHost: `www.${HOST}` });
    expect(await www.resolve(at("/pages/about"))).toMatchObject({ objectType: "page", objectId: 51 });
  });

  it("another host throws and Shopify is never asked", async () => {
    for (const url of [
      "https://other.example/products/bear",
      `https://${HOST}.attacker.example/products/bear`,
      `https://shop.${HOST}/products/bear`,
      "https://another-store.myshopify.com/products/bear",
      `https://www.${SHOP}/products/bear`,
      `https://${SHOP}.attacker.example/products/bear`,
      `ftp://${HOST}/products/bear`,
      // Another port is another origin, not the storefront.
      `https://${HOST}:8443/products/bear`,
      `https://${SHOP}:8080/products/bear`,
      "not a url",
    ]) {
      const err = await rejects(c.resolve(url));
      expect(err.transient, url).toBe(false);
      expect(err.authFailed, url).toBe(false);
    }
    expect(shop.calls).toHaveLength(0);
  });

  it("an id Shopify returns for another kind of object is not trusted", async () => {
    shop.on("HuiProductByHandle", () => ({ productByIdentifier: { id: "gid://shopify/Collection/31", handle: "bear" } }));
    expect(await c.resolve(at("/products/bear"))).toEqual(unmapped(at("/products/bear")));
    shop.on("HuiProductByHandle", () => ({ productByIdentifier: { id: "gid://shopify/Product/813", handle: "bear-xl" } }));
    expect(await c.resolve(at("/products/bear"))).toEqual(unmapped(at("/products/bear")));
  });

  it("two exact matches map to nothing", async () => {
    shop.addObject({ type: "page", id: 53, handle: "about" });
    expect(await c.resolve(at("/pages/about"))).toEqual(unmapped(at("/pages/about")));
  });

  it("a Shopify outage is thrown as transient, not read as unmapped", async () => {
    shop.store.graphqlStatuses.push(502);
    expect((await rejects(c.resolve(at("/products/bear")))).transient).toBe(true);
  });
});

describe("SEO title and meta description", () => {
  const OBJECTS: [ShopifyObjectType, number, string][] = [
    ["product", 812, "/products/bear"],
    ["collection", 31, "/collections/toys"],
    ["page", 51, "/pages/about"],
    ["article", 71, "/blogs/news/gift-guide"],
  ];

  it("reads null when the SEO title was never set", async () => {
    expect(await c.read("seo_title", BEAR())).toEqual({ ok: true, value: null });
    expect(await c.read("meta_description", BEAR())).toEqual({ ok: true, value: null });
    const [call] = shop.graphqlCalls();
    expect(call.operation).toBe("HuiProductSeoField");
    expect(call.document).toContain('metafield(namespace: "global", key: $key)');
    expect(call.variables).toEqual({ id: "gid://shopify/Product/812", key: "title_tag" });
    expect(shop.graphqlCalls()[1].variables).toEqual({ id: "gid://shopify/Product/812", key: "description_tag" });
  });

  it("sets, reads back and clears the SEO title of each of the four object types", async () => {
    for (const [type, id, path] of OBJECTS) {
      const t = target(type, id, path);
      const gid = shopifyGid(type, id);
      await c.write!("seo_title", t, `Plush ${type} title`);
      expect(field(gid, "title_tag"), type).toBe(`Plush ${type} title`);
      expect(await c.read("seo_title", t), type).toEqual({ ok: true, value: `Plush ${type} title` });
      expect(await c.read("meta_description", t), type).toEqual({ ok: true, value: null });
      await c.write!("seo_title", t, null);
      expect(field(gid, "title_tag"), type).toBeUndefined();
      expect(await c.read("seo_title", t), type).toEqual({ ok: true, value: null });
    }
    const set = shop.graphqlCalls().find((call) => call.operation === "HuiMetafieldsSet")!;
    expect(set.document).toContain("metafieldsSet(metafields: $metafields)");
    expect(set.variables).toEqual({
      metafields: [{ ownerId: "gid://shopify/Product/812", namespace: "global", key: "title_tag", type: "single_line_text_field", value: "Plush product title" }],
    });
    const del = shop.graphqlCalls().find((call) => call.operation === "HuiMetafieldsDelete")!;
    expect(del.document).toContain("metafieldsDelete(metafields: $metafields)");
    expect(del.variables).toEqual({ metafields: [{ ownerId: "gid://shopify/Product/812", namespace: "global", key: "title_tag" }] });
  });

  it("writes the meta description to its own metafield and leaves the title alone", async () => {
    shop.store.objects.get("gid://shopify/Product/812")!.metafields["global.title_tag"] = "Bear title";
    await c.write!("meta_description", BEAR(), "A soft bear for snack lovers.");
    expect(field("gid://shopify/Product/812", "description_tag")).toBe("A soft bear for snack lovers.");
    expect(field("gid://shopify/Product/812", "title_tag")).toBe("Bear title");
    // An empty value clears, like null.
    await c.write!("meta_description", BEAR(), "  ");
    expect(field("gid://shopify/Product/812", "description_tag")).toBeUndefined();
    expect(field("gid://shopify/Product/812", "title_tag")).toBe("Bear title");
  });

  it("an object that is gone reads as not there, without a retry", async () => {
    const gone = target("product", 999, "/products/gone");
    expect(await c.read("seo_title", gone)).toEqual({ ok: false, reason: "This page no longer exists in Shopify.", transient: false });
    // A product id that now belongs to nothing of that type.
    expect(await c.read("seo_title", target("page", 812, "/pages/bear"))).toEqual({
      ok: false,
      reason: "This page no longer exists in Shopify.",
      transient: false,
    });
  });

  it("a target without a Shopify object is not read or written", async () => {
    const targets: ChangeTarget[] = [
      { url: `https://${HOST}/`, objectType: null, objectId: null },
      { url: `https://${HOST}/x`, objectType: "post", objectId: 812 },
      { url: `https://${HOST}/products/bear`, objectType: "product", objectId: null },
      { url: `https://${HOST}/products/bear`, objectType: "product", objectId: -1 },
      { url: `https://${HOST}/products/bear`, objectType: "product", objectId: 1.5 },
    ];
    for (const t of targets) {
      const read = await c.read("seo_title", t);
      expect(read.ok).toBe(false);
      if (!read.ok) expect(read.transient).toBe(false);
      expect((await rejects(c.write!("seo_title", t, "Title"))).transient).toBe(false);
    }
    expect(shop.calls).toHaveLength(0);
  });

  it("a type this connector can't read or write yet is refused, not guessed", async () => {
    const read = await c.read("canonical", BEAR());
    expect(read).toMatchObject({ ok: false, transient: false });
    expect((await rejects(c.write!("canonical", BEAR(), "https://x.example/"))).transient).toBe(false);
    expect(shop.calls).toHaveLength(0);
  });

  it("a Shopify outage on a read is transient", async () => {
    shop.store.graphqlStatuses.push(503);
    expect(await c.read("seo_title", BEAR())).toMatchObject({ ok: false, transient: true });
  });

  it("a userError fails the write with Shopify's message, scrubbed", async () => {
    shop.store.userErrors.HuiMetafieldsSet = [{ field: ["metafields", "0", "value"], message: "  Value <b>is too\nlong</b> (maximum is 5000 characters)  " }];
    const err = await rejects(c.write!("seo_title", BEAR(), "Plush bear"));
    expect(err.message).toBe("Value is too long (maximum is 5000 characters)");
    expect(err.transient).toBe(false);
    expect(err.authFailed).toBe(false);
    expect(field("gid://shopify/Product/812", "title_tag")).toBeUndefined();

    shop.store.objects.get("gid://shopify/Product/812")!.metafields["global.title_tag"] = "Bear title";
    shop.store.userErrors.HuiMetafieldsDelete = [{ field: null, message: "Metafield <i>can't</i> be deleted." }];
    const del = await rejects(c.write!("seo_title", BEAR(), null));
    expect(del.message).toBe("Metafield can't be deleted.");
    expect(del.transient).toBe(false);
    expect(field("gid://shopify/Product/812", "title_tag")).toBe("Bear title");
  });

  it("never writes a value it would have to change: markup and over-long text are refused", async () => {
    for (const bad of ["Plush <script>alert(1)</script>bear", "Plush <b>bear</b>", "x".repeat(TEXT_LIMIT.seo_title + 1)]) {
      expect((await rejects(c.write!("seo_title", BEAR(), bad))).transient).toBe(false);
    }
    expect((await rejects(c.write!("meta_description", BEAR(), "y".repeat(TEXT_LIMIT.meta_description + 1)))).transient).toBe(false);
    expect(shop.calls).toHaveLength(0);
    // Up to the limit is fine, and the limits are the queue's own.
    await c.write!("seo_title", BEAR(), "x".repeat(TEXT_LIMIT.seo_title));
    expect(field("gid://shopify/Product/812", "title_tag")).toHaveLength(300);
  });

  /** Shopify stores `stored` whatever HUI sends in its first `metafieldsSet`; later calls behave normally. */
  const storesDifferently = (stored: string) => {
    let done = false;
    shop.setIntercept((call) => {
      if (call.operation !== "HuiMetafieldsSet" || done) return undefined;
      done = true;
      shop.store.objects.get("gid://shopify/Product/812")!.metafields["global.title_tag"] = stored;
      return shop.json(200, { data: { metafieldsSet: { metafields: [{ namespace: "global", key: "title_tag", value: stored }], userErrors: [] } } });
    });
  };

  it("puts the old value back when Shopify stored something different from what HUI sent", async () => {
    shop.store.objects.get("gid://shopify/Product/812")!.metafields["global.title_tag"] = "Bear title";
    storesDifferently("Something else");
    const err = await rejects(c.write!("seo_title", BEAR(), "Plush bear"));
    expect(err.transient).toBe(false);
    expect(err.message).toBe("Shopify saved something different from what HUI sent, so HUI put the old value back.");
    expect(err.liveValue).toBe("Bear title");
    expect(field("gid://shopify/Product/812", "title_tag")).toBe("Bear title");
    // The value from before, the write, then exactly one restore.
    expect(operations()).toEqual(["HuiProductSeoField", "HuiMetafieldsSet", "HuiMetafieldsSet"]);
    expect(shop.graphqlCalls()[2].variables).toEqual({
      metafields: [{ ownerId: "gid://shopify/Product/812", namespace: "global", key: "title_tag", type: "single_line_text_field", value: "Bear title" }],
    });
  });

  it("puts nothing-set back by deleting the metafield when Shopify stored something different", async () => {
    storesDifferently("Something else");
    const err = await rejects(c.write!("seo_title", BEAR(), "Plush bear"));
    expect(err.liveValue).toBeNull();
    expect(field("gid://shopify/Product/812", "title_tag")).toBeUndefined();
    expect(operations()).toEqual(["HuiProductSeoField", "HuiMetafieldsSet", "HuiMetafieldsDelete"]);
  });

  it("when the old value can't be put back, still fails and says what is live", async () => {
    shop.store.objects.get("gid://shopify/Product/812")!.metafields["global.title_tag"] = "Bear title";
    let sets = 0;
    shop.setIntercept((call) => {
      if (call.operation !== "HuiMetafieldsSet") return undefined;
      sets += 1;
      if (sets > 1) return shop.json(502, { errors: "Bad Gateway" });
      shop.store.objects.get("gid://shopify/Product/812")!.metafields["global.title_tag"] = "Something else";
      return shop.json(200, { data: { metafieldsSet: { metafields: [{ namespace: "global", key: "title_tag", value: "Something else" }], userErrors: [] } } });
    });
    const err = await rejects(c.write!("seo_title", BEAR(), "Plush bear"));
    expect(err.transient).toBe(false);
    expect(err.message).toBe("Shopify saved something different from what HUI sent, and HUI could not put the old value back.");
    expect(err.liveValue).toBe("Something else");
    expect(err.message).not.toContain("Something else");
    expect(sets).toBe(2);

    // A userError on the restore is a failed restore too.
    sets = 0;
    shop.setIntercept(null);
    storesDifferently("Something else");
    shop.store.userErrors.HuiMetafieldsSet = [{ field: null, message: "Value is invalid." }];
    const refused = await rejects(c.write!("seo_title", BEAR(), "Plush bear"));
    expect(refused.message).toBe("Shopify saved something different from what HUI sent, and HUI could not put the old value back.");
    expect(refused.liveValue).toBe("Something else");
  });

  it("a write to an object that is gone sends no mutation", async () => {
    const err = await rejects(c.write!("seo_title", target("product", 999, "/products/gone"), "Title"));
    expect(err.message).toBe("This page no longer exists in Shopify.");
    expect(err.transient).toBe(false);
    expect(mutations()).toHaveLength(0);
  });

  it("a write Shopify answered without saying what it stored is not taken as done", async () => {
    shop.setIntercept((call) =>
      call.operation === "HuiMetafieldsSet" ? shop.json(200, { data: { metafieldsSet: { metafields: [], userErrors: [] } } }) : undefined,
    );
    const err = await rejects(c.write!("seo_title", BEAR(), "Plush bear"));
    expect(err.transient).toBe(false);
    expect(err.liveValue).toBeUndefined();
  });

  it("GraphQL errors alongside data fail the write", async () => {
    shop.setIntercept((call) =>
      call.operation === "HuiMetafieldsSet"
        ? shop.json(200, {
            errors: [{ message: "Access denied for metafieldsSet field.", extensions: { code: "ACCESS_DENIED" } }],
            data: { metafieldsSet: null },
          })
        : undefined,
    );
    const err = await rejects(c.write!("seo_title", BEAR(), "Plush bear"));
    expect(err.transient).toBe(false);
    expect(err.message).not.toContain("Access denied");
  });

  it("never sends a delete of store content, and never asks for customers, orders or comments", async () => {
    await c.resolve(`https://${HOST}/blogs/news/gift-guide`);
    await c.write!("seo_title", BEAR(), "Plush bear");
    await c.read("seo_title", BEAR());
    await c.write!("seo_title", BEAR(), null);
    for (const call of shop.graphqlCalls()) {
      expect(call.document).not.toMatch(/articleDelete|productDelete|pageDelete|collectionDelete|fileDelete/);
      expect(call.document).not.toMatch(/customer|order|comments/i);
    }
    expect(mutations().map((call) => call.operation)).toEqual(["HuiMetafieldsSet", "HuiMetafieldsDelete"]);
  });
});

describe("through the review queue", () => {
  let db: Db;
  let siteId: string;
  const now = () => new Date("2026-12-15T10:00:00Z");
  const item = async (id: string) => (await db.select().from(changeItems).where(eq(changeItems.id, id)))[0];
  const GID = "gid://shopify/Product/812";

  async function approved(over: Partial<ProposalDraft> = {}): Promise<string> {
    const res = await upsertProposal(db, {
      siteId,
      type: "seo_title",
      target: BEAR(),
      currentValue: "Bear",
      proposedValue: "Plush snack bear, 30 cm",
      reason: "Too short.",
      mode: "shopify",
      ...over,
    });
    if (!("id" in res)) throw new Error(`skipped: ${res.skipped}`);
    expect(await approveItem(db, res.id, "acct")).toBe(true);
    return res.id;
  }

  beforeEach(async () => {
    vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
    db = await createTestDb();
    const [site] = await db
      .insert(sites)
      .values({ accountId: "acct", url: `https://${HOST}/`, domain: HOST })
      .returning();
    siteId = site.id;
    // The store pays for HUI in Shopify (Task 10's plan gate).
    await db.insert(shopifyInstallations).values({ shopDomain: SHOP, appId: "id", status: "active", installedAt: new Date(), billingStatus: "active" });
    await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] });
    shop.store.objects.get(GID)!.metafields["global.title_tag"] = "Bear";
  });

  it("applies a meta description and stores the pre-change value", async () => {
    shop.store.objects.get(GID)!.metafields["global.description_tag"] = "A bear.";
    const id = await approved({ type: "meta_description", currentValue: "A bear.", proposedValue: "A soft 30 cm bear shaped like your favourite snack." });
    expect(await applyItem(db, id, c, now)).toBe("applied");
    expect(field(GID, "description_tag")).toBe("A soft 30 cm bear shaped like your favourite snack.");
    expect(field(GID, "title_tag")).toBe("Bear");
    expect(await item(id)).toMatchObject({
      status: "applied",
      mode: "shopify",
      preChangeValue: "A bear.",
      appliedValue: "A soft 30 cm bear shaped like your favourite snack.",
      appliedAt: now(),
      error: null,
    });
    // Stale check, the connector's own read of the value from before, the write, then the read-back that proves it.
    expect(operations()).toEqual(["HuiProductSeoField", "HuiProductSeoField", "HuiMetafieldsSet", "HuiProductSeoField"]);
  });

  it("Review Focus 1: goes stale when the SEO title changed in Shopify after the proposal", async () => {
    const id = await approved();
    // The owner saves a new title in Shopify admin just before HUI's first request is answered.
    shop.setHook((call, store) => {
      if (shop.graphqlCalls().length === 1) store.objects.get(GID)!.metafields["global.title_tag"] = "Owner's own title";
    });
    expect(await applyItem(db, id, c, now)).toBe("stale");
    expect(operations()).not.toContain("HuiMetafieldsSet");
    expect(mutations()).toHaveLength(0);
    expect(shop.calls.some((call) => (call.document ?? "").includes("metafieldsSet"))).toBe(false);
    expect(field(GID, "title_tag")).toBe("Owner's own title");
    expect(await item(id)).toMatchObject({ status: "stale", appliedAt: null, preChangeValue: null });
  });

  it("goes stale when the owner cleared the SEO title after the proposal", async () => {
    const id = await approved();
    delete shop.store.objects.get(GID)!.metafields["global.title_tag"];
    expect(await applyItem(db, id, c, now)).toBe("stale");
    expect(mutations()).toHaveLength(0);
  });

  it("undo puts the earlier value back", async () => {
    const id = await approved();
    expect(await applyItem(db, id, c, now)).toBe("applied");
    expect(field(GID, "title_tag")).toBe("Plush snack bear, 30 cm");
    expect(await undoItem(db, id, c, now)).toBe("rolled_back");
    expect(field(GID, "title_tag")).toBe("Bear");
    expect(await item(id)).toMatchObject({ status: "rolled_back", rolledBackAt: now() });
  });

  it("undo restores nothing-set by deleting the metafield", async () => {
    delete shop.store.objects.get(GID)!.metafields["global.title_tag"];
    const id = await approved({ currentValue: null });
    expect(await applyItem(db, id, c, now)).toBe("applied");
    expect(await item(id)).toMatchObject({ status: "applied", preChangeValue: null, appliedValue: "Plush snack bear, 30 cm" });
    expect(field(GID, "title_tag")).toBe("Plush snack bear, 30 cm");
    const before = shop.graphqlCalls().length;
    expect(await undoItem(db, id, c, now)).toBe("rolled_back");
    expect("global.title_tag" in shop.store.objects.get(GID)!.metafields).toBe(false);
    expect(operations().slice(before)).toEqual(["HuiProductSeoField", "HuiMetafieldsDelete", "HuiProductSeoField"]);
    expect(await item(id)).toMatchObject({ status: "rolled_back", rolledBackAt: now(), error: null });
  });

  it("Review Focus 1: undo is refused when the value changed since HUI applied it", async () => {
    const id = await approved();
    expect(await applyItem(db, id, c, now)).toBe("applied");
    const sent = mutations().length;
    shop.setHook((call, store) => {
      if (call.operation === "HuiProductSeoField") store.objects.get(GID)!.metafields["global.title_tag"] = "Owner changed it again";
    });
    expect(await undoItem(db, id, c, now)).toBe("changed");
    expect(mutations()).toHaveLength(sent);
    expect(field(GID, "title_tag")).toBe("Owner changed it again");
    expect(await item(id)).toMatchObject({ status: "applied", error: UNDO_CHANGED_MESSAGE });
    expect(UNDO_CHANGED_MESSAGE).toBe("Changed since HUI applied it; not undone.");
  });

  it("a userError fails the item with Shopify's message and keeps the value from before", async () => {
    const id = await approved();
    shop.store.userErrors.HuiMetafieldsSet = [{ field: null, message: "Value is invalid." }];
    expect(await applyItem(db, id, c, now)).toBe("failed");
    expect(await item(id)).toMatchObject({ status: "failed", error: "Value is invalid.", preChangeValue: "Bear", appliedAt: null });
    expect(field(GID, "title_tag")).toBe("Bear");
  });

  it("a put-back after nothing was set says nothing is set now", async () => {
    delete shop.store.objects.get(GID)!.metafields["global.title_tag"];
    const id = await approved({ currentValue: null });
    let done = false;
    shop.setIntercept((call) => {
      if (call.operation !== "HuiMetafieldsSet" || done) return undefined;
      done = true;
      shop.store.objects.get(GID)!.metafields["global.title_tag"] = "Something else";
      return shop.json(200, { data: { metafieldsSet: { metafields: [{ namespace: "global", key: "title_tag", value: "Something else" }], userErrors: [] } } });
    });
    expect(await applyItem(db, id, c, now)).toBe("failed");
    expect((await item(id)).error).toBe(
      "Shopify saved something different from what HUI sent, so HUI put the old value back. Live on your site now: nothing set",
    );
    expect("global.title_tag" in shop.store.objects.get(GID)!.metafields).toBe(false);
  });

  it("a put-back Shopify refuses with a rejected token marks the connection and fails with the reconnect copy", async () => {
    const id = await approved();
    let sets = 0;
    shop.setIntercept((call) => {
      if (call.operation !== "HuiMetafieldsSet") return undefined;
      sets += 1;
      if (sets > 1) return shop.json(401, { errors: "[API] Invalid API key or access token" });
      shop.store.objects.get(GID)!.metafields["global.title_tag"] = "Something else";
      return shop.json(200, { data: { metafieldsSet: { metafields: [{ namespace: "global", key: "title_tag", value: "Something else" }], userErrors: [] } } });
    });
    expect(await applyItem(db, id, c, now)).toBe("failed");
    const row = await item(id);
    expect(row.error).toBe(`${authFailedItemMessage("shopify")} Live on your site now: Something else`);
    const [conn] = await db.select().from(connections).where(eq(connections.siteId, siteId));
    expect(conn.status).toBe("error");
  });

  it("an item proposed for WordPress is not applied by the Shopify connector", async () => {
    const id = await approved({ mode: "wordpress" });
    expect(await applyItem(db, id, c, now)).toBe("failed");
    expect(shop.calls).toHaveLength(0);
    expect(field(GID, "title_tag")).toBe("Bear");
  });
});
