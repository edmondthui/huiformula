import { beforeEach, describe, expect, it } from "vitest";
import { shopifyCapabilities, shopifyConnector } from "@/lib/connectors/shopify";
import { shopifyClient } from "@/lib/connectors/shopify-client";
import { ConnectorError, type Connector, type NewPost } from "@/lib/connectors/types";
import { fakeShopify, type FakeShopify } from "../../helpers/fake-shopify";

const SHOP = "hui-dev-test.myshopify.com";
const HOST = "snackplush.example";
const SCOPES = ["write_products", "write_content", "write_files"];

let shop: FakeShopify;
let c: Connector;

const POST: NewPost = {
  title: "Wash a plush",
  html: "<h2>Why</h2><p>Body</p>",
  slug: "wash-a-plush",
  excerpt: "How to wash a plush & keep it <soft>.",
  status: "draft",
  categoryId: null,
};

const operations = () => shop.graphqlCalls().map((call) => call.operation);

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
  shop = fakeShopify({ shop: SHOP });
  c = shopifyConnector(
    { shopDomain: SHOP, primaryHost: HOST, shopName: "Snack Plush", scopes: SCOPES, capabilities: shopifyCapabilities(SCOPES) },
    shopifyClient({ shopDomain: SHOP, getToken: async () => shop.store.accessToken, fetch: shop.fetch, sleep: async () => undefined }),
  );
});

describe("Shopify blog articles", () => {
  it("lists the store's blogs for the picker", async () => {
    shop.addBlog({ id: 109876543210, title: "Recipes", handle: "recipes" });
    shop.addBlog({ id: 98765432101, title: "News", handle: "news" });
    expect(await c.categoryOptions!()).toEqual([
      { id: 98765432101, name: "News" },
      { id: 109876543210, name: "Recipes" },
    ]);
  });

  it("creates a hidden article in the chosen blog and returns its storefront link", async () => {
    shop.addBlog({ id: 98765432101, title: "News", handle: "news" });
    shop.addBlog({ id: 109876543210, title: "Plush care", handle: "plush-care" });
    const made = await c.createPost!({ ...POST, categoryId: 109876543210 });
    const [article] = shop.articles();
    expect(made).toEqual({ id: article.id, link: `https://${HOST}/blogs/plush-care/wash-a-plush`, status: "draft" });
    expect(String(made.id)).toHaveLength(13);
    expect(article).toMatchObject({
      blog: "plush-care",
      title: "Wash a plush",
      handle: "wash-a-plush",
      body: "<h2>Why</h2><p>Body</p>",
      summary: "<p>How to wash a plush &amp; keep it &lt;soft&gt;.</p>",
      author: "Snack Plush",
      isPublished: false,
    });
    const create = shop.graphqlCalls().find((call) => call.operation === "HuiArticleCreate")!;
    expect(create.variables).toEqual({
      article: {
        blogId: "gid://shopify/Blog/109876543210",
        title: "Wash a plush",
        body: "<h2>Why</h2><p>Body</p>",
        handle: "wash-a-plush",
        summary: "<p>How to wash a plush &amp; keep it &lt;soft&gt;.</p>",
        author: { name: "Snack Plush" },
        isPublished: false,
      },
    });
  });

  it("publishes it visibly when the site publishes on approve", async () => {
    shop.addBlog({ id: 98765432101, title: "News", handle: "news" });
    const made = await c.createPost!({ ...POST, status: "publish" });
    expect(made.status).toBe("publish");
    expect(shop.articles()[0].isPublished).toBe(true);
  });

  it("uses the first blog when none is chosen", async () => {
    shop.addBlog({ id: 109876543299, title: "Later", handle: "later" });
    shop.addBlog({ id: 98765432101, title: "News", handle: "news" });
    const made = await c.createPost!(POST);
    expect(made.link).toBe(`https://${HOST}/blogs/news/wash-a-plush`);
    expect(shop.articles()[0].blog).toBe("news");
  });

  it("links with the handle Shopify gave the article, not the one asked for", async () => {
    shop.addBlog({ id: 98765432101, title: "News", handle: "news" });
    shop.addObject({ type: "article", id: 71, handle: "wash-a-plush", blog: "news", title: "Owner's post" });
    const made = await c.createPost!(POST);
    expect(made.link).toBe(`https://${HOST}/blogs/news/wash-a-plush-1`);
  });

  it("a store without a blog is refused with copy", async () => {
    const err = await rejects(c.createPost!(POST));
    expect(err.message).toBe("This store has no blog yet. Add one in Shopify under Content → Blog posts.");
    expect(err.transient).toBe(false);
    expect(operations()).not.toContain("HuiArticleCreate");
  });

  it("a refused create carries Shopify's message and is not retried", async () => {
    shop.addBlog({ id: 98765432101, title: "News", handle: "news" });
    shop.store.userErrors.HuiArticleCreate = [{ field: ["article", "body"], message: "Body is too long" }];
    const err = await rejects(c.createPost!(POST));
    expect(err.message).toContain("Body is too long");
    expect(err.transient).toBe(false);
  });

  it("won't send a title or handle it would have to change", async () => {
    shop.addBlog({ id: 98765432101, title: "News", handle: "news" });
    await rejects(c.createPost!({ ...POST, title: "Wash <b>a</b> plush" }));
    await rejects(c.createPost!({ ...POST, slug: "Wash a Plush" }));
    expect(operations()).not.toContain("HuiArticleCreate");
  });

  it("finds an article by its exact handle or Shopify's numbered one, exact first", async () => {
    shop.addObject({ type: "article", id: 72, handle: "wash-a-plush-2", blog: "news", title: "Wash a plush", createdAt: "2026-12-15T11:00:00Z" });
    shop.addObject({ type: "article", id: 71, handle: "wash-a-plush", blog: "news", title: "Wash a plush", createdAt: "2026-12-15T10:00:00Z" });
    // Not Shopify's numbering of this slug: another word, a number glued on, a zero, a leading zero.
    for (const [id, handle] of [[73, "wash-a-plush-extra"], [74, "wash-a-plush-1x"], [75, "wash-a-plush-0"], [76, "wash-a-plush-01"], [77, "wash-a-plush2"]] as const) {
      shop.addObject({ type: "article", id, handle, blog: "news", title: "Wash a plush" });
    }
    expect(await c.findPostBySlug!("wash-a-plush")).toEqual([
      { id: 71, link: `https://${HOST}/blogs/news/wash-a-plush`, title: "Wash a plush", dateGmt: new Date("2026-12-15T10:00:00Z") },
      { id: 72, link: `https://${HOST}/blogs/news/wash-a-plush-2`, title: "Wash a plush", dateGmt: new Date("2026-12-15T11:00:00Z") },
    ]);
    // Each handle is quoted, so a prefix search can't push the exact one out of the page.
    const query = String(shop.graphqlCalls().find((call) => call.operation === "HuiArticlesBySlug")!.variables!.query);
    expect(query.startsWith('handle:"wash-a-plush" OR handle:"wash-a-plush-1" OR ')).toBe(true);
  });

  it("a slug that isn't a handle returns nothing and asks Shopify nothing", async () => {
    shop.addObject({ type: "article", id: 71, handle: "a", blog: "news", title: "A" });
    for (const slug of ["a OR x", 'a"b', "x:y", "a b", "", "a\\b", "(a)"]) expect(await c.findPostBySlug!(slug)).toEqual([]);
    expect(shop.graphqlCalls()).toHaveLength(0);
  });

  it("postStatus reads visibility", async () => {
    shop.addObject({ type: "article", id: 71, handle: "a", blog: "news", isPublished: true });
    shop.addObject({ type: "article", id: 72, handle: "b", blog: "news", isPublished: false });
    expect(await c.postStatus!(71)).toBe("publish");
    expect(await c.postStatus!(72)).toBe("draft");
  });

  it("postStatus is null for a deleted article", async () => {
    expect(await c.postStatus!(71)).toBeNull();
  });

  it("unpublish hides the article and frees its handle, and never deletes", async () => {
    shop.addObject({ type: "article", id: 71, handle: "wash-a-plush", blog: "news", isPublished: true });
    expect(await c.trashPost!(71)).toBe("trashed");
    expect(shop.store.objects.get("gid://shopify/Article/71")).toMatchObject({ isPublished: false, handle: "wash-a-plush-removed-71" });
    const hide = shop.graphqlCalls().find((call) => call.operation === "HuiArticleHide")!;
    expect(hide.variables).toEqual({ id: "gid://shopify/Article/71", article: { isPublished: false, handle: "wash-a-plush-removed-71", redirectNewHandle: false } });
    expect(shop.graphqlCalls().some((call) => /articleDelete/.test(call.document ?? ""))).toBe(false);
  });

  it("a handle near Shopify's 255-character limit is cut so the hidden handle still fits", async () => {
    const long = "w".repeat(250);
    shop.addObject({ type: "article", id: 71, handle: long, blog: "news", isPublished: true });
    expect(await c.trashPost!(71)).toBe("trashed");
    const hidden = shop.store.objects.get("gid://shopify/Article/71")!.handle;
    expect(hidden).toHaveLength(255);
    expect(hidden).toBe(`${"w".repeat(255 - "-removed-71".length)}-removed-71`);
    // A second Unpublish (its reply lost) recognises it.
    expect(await c.trashPost!(71)).toBe("trashed");
    expect(operations().filter((o) => o === "HuiArticleHide")).toHaveLength(1);
  });

  it("hiding an article already hidden by HUI changes nothing", async () => {
    shop.addObject({ type: "article", id: 71, handle: "wash-a-plush-removed-71", blog: "news", isPublished: false });
    expect(await c.trashPost!(71)).toBe("trashed");
    expect(operations()).not.toContain("HuiArticleHide");
  });

  it("a handle Shopify refuses fails plainly, once", async () => {
    shop.addObject({ type: "article", id: 71, handle: "wash-a-plush", blog: "news" });
    shop.addObject({ type: "article", id: 80, handle: "wash-a-plush-removed-71", blog: "news", title: "Owner's" });
    const err = await rejects(c.trashPost!(71));
    expect(err.message).toContain("Handle has already been taken");
    expect(err.transient).toBe(false);
    expect(operations().filter((o) => o === "HuiArticleHide")).toHaveLength(1);
    expect(shop.store.objects.get("gid://shopify/Article/71")).toMatchObject({ handle: "wash-a-plush", isPublished: true });
  });

  it("unpublish of a deleted article is gone", async () => {
    expect(await c.trashPost!(71)).toBe("gone");
    expect(operations()).not.toContain("HuiArticleHide");
  });
});
