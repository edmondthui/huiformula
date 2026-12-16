import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { linkedForm } from "@/lib/connectors/html-fields";
import { differentMessage } from "@/lib/connectors/platform-copy";
import { sameShopifyImage, shopifyCapabilities, shopifyConnector, type ShopifyConn, type ShopifyObjectType } from "@/lib/connectors/shopify";
import { SHOPIFY_FORBIDDEN_MESSAGE, shopifyClient } from "@/lib/connectors/shopify-client";
import { ConnectorError, type Connector } from "@/lib/connectors/types";
import type { Db } from "@/lib/db/client";
import { changeItems, connections, shopifyInstallations, sites } from "@/lib/db/schema";
import { applyItem, undoItem } from "@/lib/queue/apply";
import { approveItem, upsertProposal, type ProposalDraft } from "@/lib/queue/items";
import type { ChangeTarget } from "@/lib/queue/types";
import { createTestDb } from "../../helpers/db";
import { fakeShopify, type FakeShopify } from "../../helpers/fake-shopify";

const SHOP = "hui-dev-test.myshopify.com";
const HOST = "snackplush.example";
const SCOPES = ["write_products", "write_content", "write_files"];
const CDN = "https://cdn.shopify.com/s/files/1/0001/0002";

const GONE_LINK = `https://${HOST}/pages/gone`;
const CARE_PAGE = `https://${HOST}/pages/care`;
const INLINE_SRC = `${CDN}/files/inline-bear.jpg?v=3`;

// Odd on purpose: a comment, CRLF, entities, double spaces and an unquoted attribute must all survive an edit.
const PRODUCT_BODY =
  `<!-- keep me -->\r\n<p>Soft &amp; <strong>squishy</strong>. See our <a href="${GONE_LINK}">care guide</a> first.</p>\n` +
  `<h2>Size &amp; fit</h2>\n<p>About 30 cm tall.</p>\n` +
  `<h2>Care</h2>\n<p>Hand wash only.  Do not tumble dry.</p>\n<img src="${INLINE_SRC}" width=400>\n`;

const ARTICLE_BODY =
  `<p>Intro  with&nbsp;spaces.</p>\n<h2>Why plush</h2>\n<p>Old reasons.</p>\n<h2>How to pick</h2>\n<p>Pick by size.</p>\n<!-- end -->`;

const PRODUCT = "gid://shopify/Product/812";
const ARTICLE = "gid://shopify/Article/71";
const PAGE = "gid://shopify/Page/51";
const COLLECTION = "gid://shopify/Collection/31";
const MEDIA_FRONT = "gid://shopify/MediaImage/9001";
const MEDIA_SIDE = "gid://shopify/MediaImage/9002";
/** How a theme prints the front image: the store's own CDN path, a size suffix and its own parameters. */
const FRONT_SRC = `https://${HOST}/cdn/shop/files/bear_800x.jpg?v=9&width=800`;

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

const target = (objectType: ShopifyObjectType, objectId: number, path: string, extra: Partial<ChangeTarget> = {}): ChangeTarget => ({
  url: `https://${HOST}${path}`,
  objectType,
  objectId,
  ...extra,
});

const BEAR = (extra: Partial<ChangeTarget> = {}) => target("product", 812, "/products/bear", extra);
const GUIDE = (extra: Partial<ChangeTarget> = {}) => target("article", 71, "/blogs/news/gift-guide", extra);
const ABOUT = (extra: Partial<ChangeTarget> = {}) => target("page", 51, "/pages/about", extra);
const TOYS = (extra: Partial<ChangeTarget> = {}) => target("collection", 31, "/collections/toys", extra);

const body = (gid: string) => shop.store.objects.get(gid)!.body;
const media = (id: string) => shop.store.objects.get(PRODUCT)!.media.find((m) => m.id === id)!;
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
  shop.addObject({
    type: "product",
    id: 812,
    handle: "bear",
    body: PRODUCT_BODY,
    media: [
      { id: MEDIA_FRONT, alt: "", url: `${CDN}/files/bear.jpg?v=9` },
      { id: MEDIA_SIDE, alt: "Side view", url: `${CDN}/files/bear-side.jpg?v=2` },
      { id: "gid://shopify/Video/9003", alt: null, url: null },
    ],
  });
  shop.addObject({ type: "collection", id: 31, handle: "toys", body: `<p>All toys.</p>\n<h2>Plush</h2>\n<p>Soft ones.</p>` });
  shop.addObject({ type: "page", id: 51, handle: "about", body: `<p>We make plush snacks.</p>\n<img class="hero" src="${CDN}/files/team.jpg?v=1">\n<h2>Team</h2>\n<p>Two people.</p>` });
  shop.addObject({ type: "article", id: 71, handle: "gift-guide", blog: "news", body: ARTICLE_BODY });
  c = connector();
});

describe("sameShopifyImage", () => {
  it("is the same file whatever the size suffix and the parameters", () => {
    expect(sameShopifyImage(`${CDN}/files/bear_800x.jpg?v=1`, `${CDN}/files/bear.jpg?v=9&width=1200`)).toBe(true);
    expect(sameShopifyImage(`${CDN}/files/bear_800x600.jpg`, `${CDN}/files/bear.jpg`)).toBe(true);
    expect(sameShopifyImage(`${CDN}/files/bear.jpg`, `${CDN}/files/bear.jpg`)).toBe(true);
    expect(sameShopifyImage(`${CDN}/files/bear_800x.jpg`, `${CDN}/files/bear_600x.jpg`)).toBe(true);
    // The store's own CDN path (how themes print images now) and a protocol-relative address.
    expect(sameShopifyImage(`https://${HOST}/cdn/shop/files/bear_800x.jpg?v=9&width=800`, `${CDN}/files/bear.jpg?v=9`)).toBe(true);
    expect(sameShopifyImage(`//${HOST}/cdn/shop/files/bear.jpg?v=9`, `${CDN}/files/bear.jpg?v=9`)).toBe(true);
    expect(sameShopifyImage(`${CDN}/products/bear_400x.png`, `${CDN}/products/bear.png`)).toBe(true);
  });

  it("is not the same file when the names differ, or it isn't a Shopify image address", () => {
    expect(sameShopifyImage(`${CDN}/files/bear.jpg`, `${CDN}/files/bear-side.jpg`)).toBe(false);
    expect(sameShopifyImage(`${CDN}/files/bear.jpg`, `${CDN}/files/bear.png`)).toBe(false);
    expect(sameShopifyImage(`${CDN}/files/bear.jpg`, `${CDN}/files/Bear.jpg`)).toBe(false);
    expect(sameShopifyImage(`${CDN}/files/bear_800.jpg`, `${CDN}/files/bear.jpg`)).toBe(false);
    // Another store's file of the same name, and another folder.
    expect(sameShopifyImage("https://cdn.shopify.com/s/files/1/0009/0009/files/bear.jpg", `${CDN}/files/bear.jpg`)).toBe(false);
    expect(sameShopifyImage(`${CDN}/files/bear.jpg`, `${CDN}/products/bear.jpg`)).toBe(false);
    expect(sameShopifyImage(`${CDN}/t/3/assets/bear.jpg`, `${CDN}/t/3/assets/bear.jpg`)).toBe(false);
    // Not Shopify's CDN at all.
    expect(sameShopifyImage("https://img.example/files/bear.jpg", `${CDN}/files/bear.jpg`)).toBe(false);
    expect(sameShopifyImage("https://img.example/files/bear.jpg", "https://img.example/files/bear.jpg")).toBe(false);
    expect(sameShopifyImage("javascript:alert(1)", `${CDN}/files/bear.jpg`)).toBe(false);
    expect(sameShopifyImage("", "")).toBe(false);
    expect(sameShopifyImage(`${CDN}/files/%E0%A4%A.jpg`, `${CDN}/files/%E0%A4%A.jpg`)).toBe(false);
  });
});

describe("body sections", () => {
  const SIZE = { sectionHeading: "Size & fit" };
  const NEW_SIZE = "<p>About 30 cm tall and 20 cm wide.</p>";

  it("reads a section from the Admin API body", async () => {
    expect(await c.read("content_edit", BEAR(SIZE))).toEqual({ ok: true, value: "<p>About 30 cm tall.</p>" });
    expect(await c.read("content_edit", GUIDE({ sectionHeading: "How to pick" }))).toEqual({ ok: true, value: "<p>Pick by size.</p>\n<!-- end -->" });
    expect(await c.read("content_edit", TOYS({ sectionHeading: "Plush" }))).toEqual({ ok: true, value: "<p>Soft ones.</p>" });
    expect(operations()).toEqual(["HuiProductBody", "HuiArticleBody", "HuiCollectionBody"]);
    expect(mutations()).toHaveLength(0);
  });

  it("rewrites one section of a product description and leaves the rest byte-identical", async () => {
    await c.write!("content_edit", BEAR(SIZE), NEW_SIZE);
    expect(body(PRODUCT)).toBe(PRODUCT_BODY.replace("<p>About 30 cm tall.</p>", NEW_SIZE));
    expect(body(PRODUCT).split(NEW_SIZE)).toEqual(PRODUCT_BODY.split("<p>About 30 cm tall.</p>"));
    // The fresh copy, then one update that carries the id and the body and nothing else.
    expect(operations()).toEqual(["HuiProductBody", "HuiProductBodyUpdate"]);
    expect(shop.graphqlCalls()[1].variables).toEqual({ product: { id: PRODUCT, descriptionHtml: body(PRODUCT) } });
    expect(await c.read("content_edit", BEAR(SIZE))).toEqual({ ok: true, value: NEW_SIZE });
  });

  it("rewrites one section of an article body and leaves the rest byte-identical", async () => {
    const next = "<p>Because it is <strong>soft</strong>.</p><ul><li>Light</li><li>Washable</li></ul>";
    await c.write!("content_edit", GUIDE({ sectionHeading: "Why plush" }), next);
    expect(body(ARTICLE)).toBe(ARTICLE_BODY.replace("<p>Old reasons.</p>", next));
    expect(operations()).toEqual(["HuiArticleBody", "HuiArticleBodyUpdate"]);
    expect(shop.graphqlCalls()[1].variables).toEqual({ id: ARTICLE, article: { body: body(ARTICLE) } });
  });

  it("writes a collection description and a page body through their own mutations", async () => {
    await c.write!("content_edit", TOYS({ sectionHeading: "Plush" }), "<p>Soft, washable ones.</p>");
    await c.write!("content_edit", ABOUT({ sectionHeading: "Team" }), "<p>Three people.</p>");
    expect(body(COLLECTION)).toBe("<p>All toys.</p>\n<h2>Plush</h2>\n<p>Soft, washable ones.</p>");
    expect(body(PAGE)).toBe(`<p>We make plush snacks.</p>\n<img class="hero" src="${CDN}/files/team.jpg?v=1">\n<h2>Team</h2>\n<p>Three people.</p>`);
    expect(operations()).toEqual(["HuiCollectionBody", "HuiCollectionBodyUpdate", "HuiPageBody", "HuiPageBodyUpdate"]);
    expect(shop.graphqlCalls()[1].variables).toEqual({ collection: { id: COLLECTION, descriptionHtml: body(COLLECTION) } });
    // 2026-10: `collectionUpdate(collection: CollectionUpdateInput!)`, not the older `input: CollectionInput!`.
    expect(shop.graphqlCalls()[1].document).toContain("$collection: CollectionUpdateInput!");
    expect(shop.graphqlCalls()[1].document).toContain("collectionUpdate(collection: $collection)");
    expect(shop.graphqlCalls()[1].document).not.toMatch(/CollectionInput\b|input:/);
    expect(shop.graphqlCalls()[3].variables).toEqual({ id: PAGE, page: { body: body(PAGE) } });
  });

  it("a concurrent edit to another section between read and write is kept", async () => {
    // The owner rewrites the Care section in Shopify admin after HUI's stale check, just before HUI's write re-reads the body.
    const ownerEdit = "<p>Machine wash cold.</p>";
    let bodyReads = 0;
    shop.setHook((call, store) => {
      if (call.operation !== "HuiProductBody") return;
      bodyReads += 1;
      if (bodyReads === 2) store.objects.get(PRODUCT)!.body = store.objects.get(PRODUCT)!.body.replace("<p>Hand wash only.  Do not tumble dry.</p>", ownerEdit);
    });
    expect(await c.read("content_edit", BEAR(SIZE))).toEqual({ ok: true, value: "<p>About 30 cm tall.</p>" });
    await c.write!("content_edit", BEAR(SIZE), NEW_SIZE);
    const sent = shop.graphqlCalls().find((call) => call.operation === "HuiProductBodyUpdate")!.variables as { product: { descriptionHtml: string } };
    expect(sent.product.descriptionHtml).toContain(ownerEdit);
    expect(sent.product.descriptionHtml).toContain(NEW_SIZE);
    expect(body(PRODUCT)).toBe(PRODUCT_BODY.replace("<p>Hand wash only.  Do not tumble dry.</p>", ownerEdit).replace("<p>About 30 cm tall.</p>", NEW_SIZE));
  });

  it("a section heading that no longer exists writes nothing", async () => {
    shop.setHook((call, store) => {
      if (call.operation === "HuiProductBody") store.objects.get(PRODUCT)!.body = PRODUCT_BODY.replace("<h2>Size &amp; fit</h2>", "<h2>Dimensions</h2>");
    });
    const err = await rejects(c.write!("content_edit", BEAR(SIZE), NEW_SIZE));
    expect(err.message).toBe("HUI couldn't find that part of the page in Shopify any more.");
    expect(err.transient).toBe(false);
    expect(err.liveValue).toBeUndefined();
    expect(mutations()).toHaveLength(0);
    expect(await c.read("content_edit", BEAR(SIZE))).toMatchObject({ ok: false, transient: false });
  });

  it("an empty value is refused as empty, not as a part that can't be found, and nothing is sent", async () => {
    for (const [type, t] of [
      ["content_edit", BEAR({ sectionHeading: "Care" })],
      ["broken_link_fix", BEAR({ linkHref: GONE_LINK })],
      ["internal_link", ABOUT({ anchorText: "plush snacks", linkTo: CARE_PAGE })],
    ] as const) {
      for (const value of ["", "   ", null]) {
        const err = await rejects(c.write!(type, t, value));
        expect(err.message).toBe("HUI won't make this part of the page empty.");
        expect(err.transient).toBe(false);
      }
    }
    expect(mutations()).toHaveLength(0);
  });

  it("a heading that is there twice, an empty section and a missing heading can't be read or written", async () => {
    shop.store.objects.get(PRODUCT)!.body = "<h2>Care</h2>\n<p>One.</p>\n<h2>Care</h2>\n<p>Two.</p>\n<h2>Empty</h2>\n<h2>Last</h2><p>x</p>";
    for (const sectionHeading of ["Care", "Empty", "Nope", undefined]) {
      const t = BEAR(sectionHeading === undefined ? {} : { sectionHeading });
      expect(await c.read("content_edit", t)).toMatchObject({ ok: false, transient: false });
    }
    expect((await rejects(c.write!("content_edit", BEAR({ sectionHeading: "Care" }), "<p>New.</p>"))).message).toBe(
      "HUI couldn't find that part of the page in Shopify any more.",
    );
    expect((await rejects(c.write!("content_edit", BEAR({ sectionHeading: "Last" }), null))).transient).toBe(false);
    expect(mutations()).toHaveLength(0);
  });

  it("never writes section HTML it would have to change to make it safe", async () => {
    for (const unsafe of ['<p>Hi</p><script>alert(1)</script>', '<p onclick="x()">Hi</p>', '<p><a href="javascript:alert(1)">x</a></p>', '<p>Hi</p><img src="https://x.example/a.png">']) {
      const err = await rejects(c.write!("content_edit", BEAR(SIZE), unsafe));
      expect(err.transient).toBe(false);
    }
    // A heading at the section's own level would split it.
    await rejects(c.write!("content_edit", BEAR(SIZE), "<h2>Another</h2><p>x</p>"));
    expect(mutations()).toHaveLength(0);
    expect(body(PRODUCT)).toBe(PRODUCT_BODY);
  });

  it("a section that holds an image, a table or an embed is never replaced", async () => {
    // The Care section runs to the end of the description and holds the inline image.
    const err = await rejects(c.write!("content_edit", BEAR({ sectionHeading: "Care" }), "<p>Machine wash cold.</p>"));
    expect(err.message).toBe("This section holds an image, a table or an embed, so HUI won't replace it.");
    expect(err.transient).toBe(false);
    shop.store.objects.get(PRODUCT)!.body = "<h2>Sizes</h2>\n<TABLE><tr><td>S</td></tr></TABLE>";
    await rejects(c.write!("content_edit", BEAR({ sectionHeading: "Sizes" }), "<p>Small only.</p>"));
    expect(mutations()).toHaveLength(0);
  });

  it("an object that is gone can't be read, and a write to it sends no mutation", async () => {
    const gone = target("product", 999, "/products/gone", SIZE);
    expect(await c.read("content_edit", gone)).toEqual({ ok: false, reason: "This page no longer exists in Shopify.", transient: false });
    expect((await rejects(c.write!("content_edit", gone, NEW_SIZE))).message).toBe("This page no longer exists in Shopify.");
    expect(mutations()).toHaveLength(0);
  });

  it("a Shopify outage on a body read is transient, and a rejected token is the caller's to act on", async () => {
    shop.store.graphqlStatuses.push(503);
    expect(await c.read("content_edit", BEAR(SIZE))).toMatchObject({ ok: false, transient: true });
    shop.store.graphqlStatuses.push(401, 401);
    const err = await rejects(c.read("content_edit", BEAR(SIZE)));
    expect(err.authFailed).toBe(true);
  });

  it("a userError fails the write with Shopify's message and leaves the body alone", async () => {
    shop.store.userErrors.HuiProductBodyUpdate = [{ field: ["descriptionHtml"], message: "Description is too long." }];
    const err = await rejects(c.write!("content_edit", BEAR(SIZE), NEW_SIZE));
    expect(err.message).toBe("Description is too long.");
    expect(err.transient).toBe(false);
    expect(body(PRODUCT)).toBe(PRODUCT_BODY);
  });

  it("puts the old body back when Shopify stored something different from what HUI sent", async () => {
    // This store drops the word "wide" from whatever it saves; the old body has none, so it goes back as it was.
    shop.store.bodyFilter = (html) => html.replace(" and 20 cm wide", "");
    const err = await rejects(c.write!("content_edit", BEAR(SIZE), NEW_SIZE));
    expect(err.message).toBe("Shopify saved something different from what HUI sent, so HUI put the old value back.");
    expect(err.transient).toBe(false);
    expect(err.liveValue).toBe("<p>About 30 cm tall.</p>");
    expect(body(PRODUCT)).toBe(PRODUCT_BODY);
    // The fresh copy, the write, then exactly one restore carrying the body exactly as it was read.
    expect(operations()).toEqual(["HuiProductBody", "HuiProductBodyUpdate", "HuiProductBodyUpdate"]);
    expect(shop.graphqlCalls()[2].variables).toEqual({ product: { id: PRODUCT, descriptionHtml: PRODUCT_BODY } });
  });

  it("when the old body can't be put back, still fails and says what is live", async () => {
    let updates = 0;
    shop.store.bodyFilter = (html) => html.replace("20 cm wide", "25 cm wide");
    shop.setIntercept((call) => {
      if (call.operation !== "HuiProductBodyUpdate") return undefined;
      updates += 1;
      return updates > 1 ? shop.json(502, { errors: "Bad Gateway" }) : undefined;
    });
    const err = await rejects(c.write!("content_edit", BEAR(SIZE), NEW_SIZE));
    expect(err.message).toBe("Shopify saved something different from what HUI sent, and HUI could not put the old value back.");
    expect(err.transient).toBe(false);
    expect(err.liveValue).toBe("<p>About 30 cm tall and 25 cm wide.</p>");
    expect(updates).toBe(2);

    // A store that changes the old body too: the restore did not bring back what was there.
    shop.setIntercept(null);
    shop.store.objects.get(PRODUCT)!.body = PRODUCT_BODY;
    shop.store.bodyFilter = (html) => html.replace(/<strong>/g, "<b>").replace(/<\/strong>/g, "</b>");
    const again = await rejects(c.write!("content_edit", BEAR(SIZE), "<p>About <strong>30 cm</strong> tall.</p>"));
    expect(again.message).toBe("Shopify saved something different from what HUI sent, and HUI could not put the old value back.");
    expect(again.liveValue).toBe("<p>About 30 cm tall.</p>");
  });

  it("a write Shopify answered without the stored body is not taken as done", async () => {
    shop.setIntercept((call) =>
      call.operation === "HuiProductBodyUpdate" ? shop.json(200, { data: { productUpdate: { product: null, userErrors: [] } } }) : undefined,
    );
    const err = await rejects(c.write!("content_edit", BEAR(SIZE), NEW_SIZE));
    expect(err.transient).toBe(false);
  });
});

describe("links", () => {
  const BROKEN = { linkHref: GONE_LINK, anchorText: "care guide" };
  const PHRASE = { anchorText: "tumble dry", linkTo: CARE_PAGE };

  it("reads a broken link as its linked form, and as its text once it is unlinked", async () => {
    expect(await c.read("broken_link_fix", BEAR(BROKEN))).toEqual({ ok: true, value: linkedForm("care guide", GONE_LINK) });
    await c.write!("broken_link_fix", BEAR(BROKEN), "care guide");
    expect(body(PRODUCT)).toBe(PRODUCT_BODY.replace(`<a href="${GONE_LINK}">care guide</a>`, "care guide"));
    expect(await c.read("broken_link_fix", BEAR(BROKEN))).toEqual({ ok: true, value: "care guide" });
    expect(await c.read("broken_link_fix", BEAR({ linkHref: `https://${HOST}/pages/never-linked`, anchorText: "nothing" }))).toMatchObject({ ok: false, transient: false });
  });

  it("won't unlink with a value that isn't the link's own text", async () => {
    const err = await rejects(c.write!("broken_link_fix", BEAR(BROKEN), "some other words"));
    expect(err.message).toBe("HUI couldn't find that part of the page in Shopify any more.");
    expect(mutations()).toHaveLength(0);
    expect(body(PRODUCT)).toBe(PRODUCT_BODY);
  });

  it("links a phrase once and refuses when it now appears twice", async () => {
    expect(await c.read("internal_link", BEAR(PHRASE))).toEqual({ ok: true, value: "tumble dry" });
    await c.write!("internal_link", BEAR(PHRASE), linkedForm("tumble dry", CARE_PAGE));
    expect(body(PRODUCT)).toBe(PRODUCT_BODY.replace("Do not tumble dry.", `Do not <a href="${CARE_PAGE}">tumble dry</a>.`));
    expect(await c.read("internal_link", BEAR(PHRASE))).toEqual({ ok: true, value: linkedForm("tumble dry", CARE_PAGE) });
    // Undo takes the link away again, byte for byte.
    await c.write!("internal_link", BEAR(PHRASE), "tumble dry");
    expect(body(PRODUCT)).toBe(PRODUCT_BODY);

    // The owner adds the phrase a second time before HUI's write re-reads the body: HUI can't tell which one was meant.
    const sent = mutations().length;
    shop.setHook((call, store) => {
      if (call.operation === "HuiProductBody") store.objects.get(PRODUCT)!.body = `${PRODUCT_BODY}<p>Never tumble dry it.</p>`;
    });
    const err = await rejects(c.write!("internal_link", BEAR(PHRASE), linkedForm("tumble dry", CARE_PAGE)));
    expect(err.message).toBe("HUI couldn't find that part of the page in Shopify any more.");
    expect(err.transient).toBe(false);
    expect(mutations()).toHaveLength(sent);
    expect(body(PRODUCT)).toBe(`${PRODUCT_BODY}<p>Never tumble dry it.</p>`);
  });

  it("links only to this store: a path, the primary host or the myshopify host", async () => {
    for (const linkTo of ["https://evil.example/pages/care", "//evil.example/x", "javascript:alert(1)", `https://${HOST}.evil.example/x`]) {
      const t = BEAR({ anchorText: "tumble dry", linkTo });
      await rejects(c.write!("internal_link", t, linkedForm("tumble dry", linkTo)));
    }
    expect(mutations()).toHaveLength(0);
    for (const linkTo of ["/pages/care", `https://www.${HOST}/pages/care`, `https://${SHOP}/pages/care`]) {
      shop.store.objects.get(PRODUCT)!.body = PRODUCT_BODY;
      const t = BEAR({ anchorText: "tumble dry", linkTo });
      await c.write!("internal_link", t, linkedForm("tumble dry", linkTo));
      expect(body(PRODUCT)).toContain(`<a href="${linkTo}">tumble dry</a>`);
    }
  });
});

describe("image alt text", () => {
  const FRONT = { imageSrc: FRONT_SRC };

  it("sets alt on the one matching product media image through fileUpdate", async () => {
    expect(await c.read("image_alt", BEAR(FRONT))).toEqual({ ok: true, value: null });
    await c.write!("image_alt", BEAR(FRONT), "A plush bear shaped like a crisp packet");
    expect(media(MEDIA_FRONT).alt).toBe("A plush bear shaped like a crisp packet");
    expect(media(MEDIA_SIDE).alt).toBe("Side view");
    expect(body(PRODUCT)).toBe(PRODUCT_BODY);
    // The description is looked at first (an inline image wins); it has no such image, so the media list decides.
    expect(operations()).toEqual(["HuiProductBody", "HuiProductMedia", "HuiProductBody", "HuiProductMedia", "HuiFileUpdate"]);
    expect(shop.graphqlCalls()[4].variables).toEqual({ files: [{ id: MEDIA_FRONT, alt: "A plush bear shaped like a crisp packet" }] });
    expect(await c.read("image_alt", BEAR(FRONT))).toEqual({ ok: true, value: "A plush bear shaped like a crisp packet" });
    // Undo back to nothing set writes an empty alt.
    await c.write!("image_alt", BEAR(FRONT), null);
    expect(media(MEDIA_FRONT).alt).toBe("");
    expect(mutations().at(-1)!.variables).toEqual({ files: [{ id: MEDIA_FRONT, alt: "" }] });
    expect(await c.read("image_alt", BEAR(FRONT))).toEqual({ ok: true, value: null });
  });

  it("two media images with the same file name → could not read", async () => {
    shop.store.objects.get(PRODUCT)!.media.push({ id: "gid://shopify/MediaImage/9004", alt: "Other", url: `${CDN}/files/bear_1024x1024.jpg?v=4` });
    expect(await c.read("image_alt", BEAR(FRONT))).toEqual({ ok: false, reason: "HUI couldn't find that image in Shopify.", transient: false });
    const err = await rejects(c.write!("image_alt", BEAR(FRONT), "A plush bear"));
    expect(err.message).toBe("HUI couldn't find that image in Shopify.");
    expect(err.transient).toBe(false);
    expect(mutations()).toHaveLength(0);
  });

  it("a media file whose real name ends in a size is matched exactly before any resized match", async () => {
    const p = shop.store.objects.get(PRODUCT)!;
    p.media.push({ id: "gid://shopify/MediaImage/9005", alt: "Plain banner", url: `${CDN}/files/banner.jpg?v=1` });
    p.media.push({ id: "gid://shopify/MediaImage/9006", alt: "Square banner", url: `${CDN}/files/banner_1024x1024.jpg?v=1` });
    expect(await c.read("image_alt", BEAR({ imageSrc: `${CDN}/files/banner_1024x1024.jpg?v=1` }))).toEqual({ ok: true, value: "Square banner" });
    // A theme's resized copy of the plain file still finds the plain file only.
    expect(await c.read("image_alt", BEAR({ imageSrc: `https://${HOST}/cdn/shop/files/banner_800x.jpg?v=1` }))).toEqual({
      ok: false,
      reason: "HUI couldn't find that image in Shopify.",
      transient: false,
    });
  });

  it("an image that is neither product media nor in the description can't be read", async () => {
    for (const imageSrc of [`https://${HOST}/cdn/shop/files/logo.png?v=1`, `${CDN}/files/logo.png`, "https://img.example/x.png", undefined]) {
      const t = BEAR(imageSrc === undefined ? {} : { imageSrc });
      expect(await c.read("image_alt", t)).toEqual({ ok: false, reason: "HUI couldn't find that image in Shopify.", transient: false });
      expect((await rejects(c.write!("image_alt", t, "Logo"))).message).toBe("HUI couldn't find that image in Shopify.");
    }
    expect(mutations()).toHaveLength(0);
  });

  it("an image of the same name on another site is not taken for the product's media", async () => {
    const elsewhere = { imageSrc: "https://evil.example/cdn/shop/files/bear.jpg" };
    expect(await c.read("image_alt", BEAR(elsewhere))).toMatchObject({ ok: false, transient: false });
    await rejects(c.write!("image_alt", BEAR(elsewhere), "A bear"));
    expect(mutations()).toHaveLength(0);
    expect(media(MEDIA_FRONT).alt).toBe("");
  });

  it("a product with more media than HUI lists is not guessed at", async () => {
    const p = shop.store.objects.get(PRODUCT)!;
    for (let i = 0; i < 60; i++) p.media.push({ id: `gid://shopify/MediaImage/${10_000 + i}`, alt: null, url: `${CDN}/files/extra-${i}.jpg` });
    expect(await c.read("image_alt", BEAR(FRONT))).toEqual({ ok: false, reason: "HUI couldn't find that image in Shopify.", transient: false });
    await rejects(c.write!("image_alt", BEAR(FRONT), "A bear"));
    expect(mutations()).toHaveLength(0);
    // The one image inside the description needs no media list.
    await c.write!("image_alt", BEAR({ imageSrc: INLINE_SRC }), "A bear");
    expect(body(PRODUCT)).toContain('alt="A bear"');
  });

  it("an image that is in the description exactly once is changed there, even when a media file has the same name", async () => {
    // The theme's address of the front image is also written into the description, once.
    const withInline = `${PRODUCT_BODY}<p><img src="${FRONT_SRC}" alt="Old inline"></p>`;
    shop.store.objects.get(PRODUCT)!.body = withInline;
    expect(await c.read("image_alt", BEAR(FRONT))).toEqual({ ok: true, value: "Old inline" });
    await c.write!("image_alt", BEAR(FRONT), "A plush bear");
    expect(body(PRODUCT)).toBe(withInline.replace('alt="Old inline"', 'alt="A plush bear"'));
    expect(media(MEDIA_FRONT).alt).toBe("");
    // The media list is never asked, and no file is touched.
    expect(operations()).toEqual(["HuiProductBody", "HuiProductBody", "HuiProductBodyUpdate"]);
  });

  it("an image that is in the description twice falls back to the one matching media file", async () => {
    const twice = `${PRODUCT_BODY}<p><img src="${FRONT_SRC}"><img src="${FRONT_SRC}"></p>`;
    shop.store.objects.get(PRODUCT)!.body = twice;
    expect(await c.read("image_alt", BEAR(FRONT))).toEqual({ ok: true, value: null });
    await c.write!("image_alt", BEAR(FRONT), "A plush bear");
    expect(media(MEDIA_FRONT).alt).toBe("A plush bear");
    expect(body(PRODUCT)).toBe(twice);
    expect(mutations().map((call) => call.operation)).toEqual(["HuiFileUpdate"]);
  });

  it("an image that is not product media is changed inline in the product description", async () => {
    const inline = { imageSrc: INLINE_SRC };
    expect(await c.read("image_alt", BEAR(inline))).toEqual({ ok: true, value: null });
    await c.write!("image_alt", BEAR(inline), 'Bear "in" a box');
    expect(body(PRODUCT)).toBe(PRODUCT_BODY.replace(`<img src="${INLINE_SRC}"`, `<img alt="Bear &quot;in&quot; a box" src="${INLINE_SRC}"`));
    expect(operations()).toEqual(["HuiProductBody", "HuiProductBody", "HuiProductBodyUpdate"]);
    expect(await c.read("image_alt", BEAR(inline))).toEqual({ ok: true, value: 'Bear "in" a box' });
    // Undo: back to no alt attribute at all, byte for byte.
    await c.write!("image_alt", BEAR(inline), null);
    expect(body(PRODUCT)).toBe(PRODUCT_BODY);
    expect(mutations().map((call) => call.operation)).toEqual(["HuiProductBodyUpdate", "HuiProductBodyUpdate"]);
  });

  it("sets alt on an inline image in a page body", async () => {
    const team = { imageSrc: `${CDN}/files/team.jpg?v=1` };
    const before = body(PAGE);
    expect(await c.read("image_alt", ABOUT(team))).toEqual({ ok: true, value: null });
    await c.write!("image_alt", ABOUT(team), "The two founders holding plush crisps");
    expect(body(PAGE)).toBe(before.replace('<img class="hero"', '<img alt="The two founders holding plush crisps" class="hero"'));
    // A page has no media list: only its body is read and written.
    expect(operations()).toEqual(["HuiPageBody", "HuiPageBody", "HuiPageBodyUpdate"]);
    expect(await c.read("image_alt", ABOUT(team))).toEqual({ ok: true, value: "The two founders holding plush crisps" });
    expect(await c.read("image_alt", ABOUT({ imageSrc: `${CDN}/files/nobody.jpg` }))).toEqual({ ok: false, reason: "HUI couldn't find that image in Shopify.", transient: false });
  });

  it("a product-media write without write_files fails plainly and sends nothing", async () => {
    const scopes = ["write_products", "write_content"];
    const limited = connector({ scopes, capabilities: shopifyCapabilities(scopes) });
    expect(limited.supports("image_alt", BEAR(FRONT))).toBe(true);
    expect(await limited.read("image_alt", BEAR(FRONT))).toEqual({ ok: true, value: null });
    const err = await rejects(limited.write!("image_alt", BEAR(FRONT), "A plush bear"));
    // Decided from the stored scopes, before any request: no HTTP status to quote.
    expect(err.message).not.toBe(SHOPIFY_FORBIDDEN_MESSAGE);
    expect(err.message).toBe(
      "HUI doesn't have permission to change this store's image files. Open HUI from Apps in your Shopify admin to update its permissions, then Refresh this item.",
    );
    expect(err.transient).toBe(false);
    expect(err.authFailed).toBe(false);
    expect(mutations()).toHaveLength(0);
    expect(media(MEDIA_FRONT).alt).toBe("");
    // An image inside the description is part of the body: no file scope needed.
    await limited.write!("image_alt", BEAR({ imageSrc: INLINE_SRC }), "Bear in a box");
    expect(body(PRODUCT)).toContain('alt="Bear in a box"');
  });

  it("never writes alt text it would have to change: markup and over-long text are refused", async () => {
    for (const unsafe of ["<b>Bear</b>", "x".repeat(301)]) {
      expect((await rejects(c.write!("image_alt", BEAR(FRONT), unsafe))).transient).toBe(false);
      expect((await rejects(c.write!("image_alt", ABOUT({ imageSrc: `${CDN}/files/team.jpg?v=1` }), unsafe))).transient).toBe(false);
    }
    expect(mutations()).toHaveLength(0);
  });

  it("puts the old alt back when Shopify stored something different from what HUI sent", async () => {
    media(MEDIA_FRONT).alt = "Old alt";
    let updates = 0;
    shop.setIntercept((call) => {
      if (call.operation !== "HuiFileUpdate") return undefined;
      updates += 1;
      if (updates > 1) return undefined;
      media(MEDIA_FRONT).alt = "Cut sh";
      return shop.json(200, { data: { fileUpdate: { files: [{ id: MEDIA_FRONT, alt: "Cut sh" }], userErrors: [] } } });
    });
    const err = await rejects(c.write!("image_alt", BEAR(FRONT), "Cut short by the store"));
    expect(err.message).toBe("Shopify saved something different from what HUI sent, so HUI put the old value back.");
    expect(err.liveValue).toBe("Old alt");
    expect(media(MEDIA_FRONT).alt).toBe("Old alt");
    expect(operations()).toEqual(["HuiProductBody", "HuiProductMedia", "HuiFileUpdate", "HuiFileUpdate"]);
    expect(shop.graphqlCalls()[3].variables).toEqual({ files: [{ id: MEDIA_FRONT, alt: "Old alt" }] });

    // The restore fails: says so, and what is live.
    updates = 0;
    shop.setIntercept((call) => {
      if (call.operation !== "HuiFileUpdate") return undefined;
      updates += 1;
      if (updates > 1) return shop.json(502, { errors: "Bad Gateway" });
      media(MEDIA_FRONT).alt = "Cut sh";
      return shop.json(200, { data: { fileUpdate: { files: [{ id: MEDIA_FRONT, alt: "Cut sh" }], userErrors: [] } } });
    });
    const stuck = await rejects(c.write!("image_alt", BEAR(FRONT), "Cut short by the store"));
    expect(stuck.message).toBe("Shopify saved something different from what HUI sent, and HUI could not put the old value back.");
    expect(stuck.liveValue).toBe("Cut sh");
    expect(stuck.transient).toBe(false);
  });

  it("a fileUpdate userError, or a reply without the file, fails the write", async () => {
    shop.store.userErrors.HuiFileUpdate = [{ field: ["files"], message: "File is not ready." }];
    expect((await rejects(c.write!("image_alt", BEAR(FRONT), "A bear"))).message).toBe("File is not ready.");
    shop.store.userErrors = {};
    shop.setIntercept((call) => (call.operation === "HuiFileUpdate" ? shop.json(200, { data: { fileUpdate: { files: [], userErrors: [] } } }) : undefined));
    expect((await rejects(c.write!("image_alt", BEAR(FRONT), "A bear"))).transient).toBe(false);
  });
});

describe("safety of every content operation", () => {
  it("never sends a delete of store content, and never asks for customers, orders or comments", async () => {
    await c.write!("content_edit", BEAR({ sectionHeading: "Size & fit" }), "<p>New.</p>");
    await c.write!("broken_link_fix", BEAR({ linkHref: GONE_LINK, anchorText: "care guide" }), "care guide");
    await c.write!("internal_link", BEAR({ anchorText: "tumble dry", linkTo: CARE_PAGE }), linkedForm("tumble dry", CARE_PAGE));
    await c.write!("image_alt", BEAR({ imageSrc: FRONT_SRC }), "A bear");
    await c.write!("image_alt", BEAR({ imageSrc: FRONT_SRC }), null);
    await c.write!("image_alt", BEAR({ imageSrc: INLINE_SRC }), "A bear");
    await c.write!("content_edit", GUIDE({ sectionHeading: "Why plush" }), "<p>New.</p>");
    await c.write!("content_edit", ABOUT({ sectionHeading: "Team" }), "<p>New.</p>");
    await c.write!("content_edit", TOYS({ sectionHeading: "Plush" }), "<p>New.</p>");
    expect(mutations().length).toBe(9);
    for (const call of shop.graphqlCalls()) {
      expect(call.document).not.toMatch(/Delete\b|delete[A-Z]|referencesToRemove|originalSource/);
      expect(call.document).not.toMatch(/customer|order|comments/i);
    }
    expect(new Set(mutations().map((call) => call.operation))).toEqual(
      new Set(["HuiProductBodyUpdate", "HuiArticleBodyUpdate", "HuiPageBodyUpdate", "HuiCollectionBodyUpdate", "HuiFileUpdate"]),
    );
  });

  it("a target without a Shopify object is not read or written", async () => {
    const t: ChangeTarget = { url: `https://${HOST}/`, objectType: null, objectId: null, sectionHeading: "Care", imageSrc: FRONT_SRC };
    for (const type of ["content_edit", "broken_link_fix", "internal_link", "image_alt"] as const) {
      expect(await c.read(type, t)).toMatchObject({ ok: false, transient: false });
      expect((await rejects(c.write!(type, t, "x"))).transient).toBe(false);
    }
    expect(shop.calls).toHaveLength(0);
  });
});

describe("through the review queue", () => {
  let db: Db;
  let siteId: string;
  const now = () => new Date("2026-12-15T10:00:00Z");
  const item = async (id: string) => (await db.select().from(changeItems).where(eq(changeItems.id, id)))[0];

  async function approved(draft: Pick<ProposalDraft, "type" | "target" | "currentValue" | "proposedValue">): Promise<string> {
    const res = await upsertProposal(db, { siteId, reason: "Because.", mode: "shopify", ...draft });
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
  });

  it("unlinks a broken link and undo restores it", async () => {
    const t = BEAR({ linkHref: GONE_LINK, anchorText: "care guide" });
    const id = await approved({ type: "broken_link_fix", target: t, currentValue: linkedForm("care guide", GONE_LINK), proposedValue: "care guide" });
    expect(await applyItem(db, id, c, now)).toBe("applied");
    expect(body(PRODUCT)).toBe(PRODUCT_BODY.replace(`<a href="${GONE_LINK}">care guide</a>`, "care guide"));
    expect(await item(id)).toMatchObject({ status: "applied", preChangeValue: linkedForm("care guide", GONE_LINK), appliedValue: "care guide", error: null });
    // Stale check, the write's own fresh copy, the update, then the read-back.
    expect(operations()).toEqual(["HuiProductBody", "HuiProductBody", "HuiProductBodyUpdate", "HuiProductBody"]);

    expect(await undoItem(db, id, c, now)).toBe("rolled_back");
    expect(body(PRODUCT)).toBe(PRODUCT_BODY);
    expect(await item(id)).toMatchObject({ status: "rolled_back", rolledBackAt: now() });
  });

  it("applies a section rewrite and undo puts the old section back", async () => {
    const t = BEAR({ sectionHeading: "Size & fit" });
    const id = await approved({ type: "content_edit", target: t, currentValue: "<p>About 30 cm tall.</p>", proposedValue: "<p>About 30 cm tall and 20 cm wide.</p>" });
    expect(await applyItem(db, id, c, now)).toBe("applied");
    expect(body(PRODUCT)).toBe(PRODUCT_BODY.replace("<p>About 30 cm tall.</p>", "<p>About 30 cm tall and 20 cm wide.</p>"));
    expect(await undoItem(db, id, c, now)).toBe("rolled_back");
    expect(body(PRODUCT)).toBe(PRODUCT_BODY);
  });

  it("Review Focus 1: goes stale when the owner edited that section in Shopify after the proposal", async () => {
    const t = BEAR({ sectionHeading: "Size & fit" });
    const id = await approved({ type: "content_edit", target: t, currentValue: "<p>About 30 cm tall.</p>", proposedValue: "<p>About 30 cm tall and 20 cm wide.</p>" });
    const owners = PRODUCT_BODY.replace("<p>About 30 cm tall.</p>", "<p>Exactly 31 cm tall.</p>");
    shop.store.objects.get(PRODUCT)!.body = owners;
    expect(await applyItem(db, id, c, now)).toBe("stale");
    expect(mutations()).toHaveLength(0);
    expect(body(PRODUCT)).toBe(owners);
  });

  it("applies product media alt text, and undo is refused after the owner changed it again", async () => {
    const t = BEAR({ imageSrc: FRONT_SRC });
    const id = await approved({ type: "image_alt", target: t, currentValue: null, proposedValue: "A plush bear" });
    expect(await applyItem(db, id, c, now)).toBe("applied");
    expect(media(MEDIA_FRONT).alt).toBe("A plush bear");
    expect(await item(id)).toMatchObject({ status: "applied", preChangeValue: null, appliedValue: "A plush bear" });
    media(MEDIA_FRONT).alt = "Owner's own words";
    const sent = mutations().length;
    expect(await undoItem(db, id, c, now)).toBe("changed");
    expect(mutations()).toHaveLength(sent);
    expect(media(MEDIA_FRONT).alt).toBe("Owner's own words");
  });

  it("read-back differing from what was sent fails the item with what is live now", async () => {
    // This store rewrites <strong> as <b> on save. The body it already holds went through that, so it goes back unchanged.
    const stored = PRODUCT_BODY.replace("<strong>squishy</strong>", "<b>squishy</b>");
    shop.store.objects.get(PRODUCT)!.body = stored;
    shop.store.bodyFilter = (html) => html.replace(/<strong>/g, "<b>").replace(/<\/strong>/g, "</b>");
    const t = BEAR({ sectionHeading: "Size & fit" });
    const id = await approved({ type: "content_edit", target: t, currentValue: "<p>About 30 cm tall.</p>", proposedValue: "<p>About <strong>30 cm</strong> tall.</p>" });
    expect(await applyItem(db, id, c, now)).toBe("failed");
    const row = await item(id);
    expect(row).toMatchObject({ status: "failed", appliedAt: null, preChangeValue: "<p>About 30 cm tall.</p>" });
    // The platform's "saved something different" sentence, what HUI did about it, and what is live.
    expect(row.error).toBe(
      `${differentMessage("shopify").replace(/\.$/, "")}, so HUI put the old value back. Live on your site now: <p>About 30 cm tall.</p>`,
    );
    expect(body(PRODUCT)).toBe(stored);
  });
});
