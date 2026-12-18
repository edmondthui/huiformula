import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { changedPostNote, PUBLISH_COPY, publishCopy } from "@/lib/articles/copy";
import {
  abandonPublish,
  markPublishedManually,
  markUnpublishedManually,
  publishArticle,
  reapStuckPublishing,
  retryPublishMeta,
  startPublishing,
  unpublishArticle,
} from "@/lib/articles/publish";
import { PARTIAL_PUBLISH_COPY } from "@/lib/articles/types";
import { manualConnector } from "@/lib/connectors/manual";
import { shopifyCapabilities, shopifyConnector } from "@/lib/connectors/shopify";
import { shopifyClient } from "@/lib/connectors/shopify-client";
import type { Connector } from "@/lib/connectors/types";
import { capabilitiesFor, wordpressConnector, type WordPressConn } from "@/lib/connectors/wordpress";
import { FORBIDDEN_MESSAGE } from "@/lib/connectors/wp-client";
import type { Db } from "@/lib/db/client";
import type { ChangeTarget } from "@/lib/queue/types";
import { articleTopics, articles, connections, shopifyInstallations, shopifyPlanRemainders, sites, subscriptions, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";
import { fakeShopify, type FakeShopify } from "../../helpers/fake-shopify";
import { fakeWordPress } from "../../helpers/fake-wp";

let db: Db;
let siteId: string;
let n = 0;

function wordpress(over: Partial<WordPressConn> = {}) {
  const wp = fakeWordPress();
  const status = { pluginVersion: "1.1.0", seoPlugin: "yoast" as const, canManageOptions: true, ...over };
  const conn: WordPressConn = { wpUrl: wp.origin, wpUser: wp.user, password: wp.password, ...status, capabilities: capabilitiesFor(status) };
  return { wp, c: wordpressConnector(conn, wp.fetch) };
}

const WRITTEN = { title: "Wash a plush", metaDescription: "How to wash a plush.", slug: "wash-a-plush", html: "<p>Body</p>" };

async function addArticle(status: "ready" | "publishing" | "published", extra: Partial<typeof articles.$inferInsert> = {}) {
  n += 1;
  const [t] = await db
    .insert(articleTopics)
    .values({ siteId, title: `T${n}`, targetQuery: `q${n}`, queryKey: `q${n}`, intent: "informational", source: "manual", status: "accepted" })
    .returning();
  const [a] = await db.insert(articles).values({ siteId, topicId: t.id, status, ...WRITTEN, ...extra }).returning();
  return a.id;
}
const article = async (id: string) => (await db.select().from(articles).where(eq(articles.id, id)))[0];

/** A scripted Shopify blog: createPost returns an article id; the meta write goes to an `article` target. */
function shopify(over: Partial<Connector> = {}) {
  const writes: { type: string; target: ChangeTarget; value: string | null }[] = [];
  const c: Connector = {
    platform: "shopify",
    supports: () => true,
    resolve: async (url) => ({ url, objectType: "article", objectId: 900 }),
    read: async () => ({ ok: true, value: null }),
    write: async (type, target, value) => {
      writes.push({ type, target, value });
    },
    createPost: async () => ({ id: 900, link: "https://shop.example/blogs/news/wash-a-plush", status: "draft" }),
    ...over,
  };
  return { c, writes };
}

beforeEach(async () => {
  db = await createTestDb();
  await db.insert(user).values({ id: "acct", name: "Owner", email: "owner@shop.example", emailVerified: true });
  const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://shop.example/", domain: "shop.example" }).returning();
  siteId = s.id;
});

/** Links the site to a store; `billingStatus` is what the Partner API last said about its HUI plan. */
async function linkStore(billingStatus: "active" | "none") {
  await db.insert(shopifyInstallations).values({ shopDomain: "hui-dev-test.myshopify.com", shopGid: "gid://shopify/Shop/1", appId: "id", status: "active", installedAt: new Date(), billingStatus });
  await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
}

describe("publishArticle on Shopify", () => {
  beforeEach(async () => {
    await linkStore("active");
  });

  it("publishes through a shopify connector and writes the meta description to an article target", async () => {
    const { c, writes } = shopify();
    const id = await addArticle("publishing");
    expect(await publishArticle(db, id, c)).toBe("published");
    expect(await article(id)).toMatchObject({ status: "published", wpPostId: 900, wpPostUrl: "https://shop.example/blogs/news/wash-a-plush", publishNote: publishCopy("shopify").hidden });
    expect(writes).toEqual([
      {
        type: "meta_description",
        target: { url: "https://shop.example/blogs/news/wash-a-plush", objectType: "article", objectId: 900 },
        value: "How to wash a plush.",
      },
    ]);
  });

  it("not-connected copy names Shopify", async () => {
    const id = await addArticle("publishing");
    const { c } = shopify({ createPost: undefined });
    expect(await publishArticle(db, id, c)).toBe("failed");
    expect((await article(id)).error).toBe(publishCopy("shopify").notConnected);
    expect((await article(id)).error).toContain("Shopify");
  });
});

describe("publishing to a Shopify blog", () => {
  const SCOPES = ["write_products", "write_content", "write_files"];
  let shop: FakeShopify;
  let c: Connector;

  beforeEach(async () => {
    await linkStore("active");
    shop = fakeShopify();
    shop.addBlog({ id: 98765432101, title: "News", handle: "news" });
    c = shopifyConnector(
      { shopDomain: shop.store.shop, primaryHost: "shop.example", shopName: "Snack Plush", scopes: SCOPES, capabilities: shopifyCapabilities(SCOPES) },
      shopifyClient({ shopDomain: shop.store.shop, getToken: async () => shop.store.accessToken, fetch: shop.fetch, sleep: async () => undefined }),
    );
  });

  const creates = () => shop.graphqlCalls().filter((call) => call.operation === "HuiArticleCreate");

  it("publishes as a hidden article and sets the meta description metafield", async () => {
    const id = await addArticle("ready");
    await startPublishing(db, siteId, id);
    expect(await publishArticle(db, id, c)).toBe("published");
    const [made] = shop.articles();
    expect(made).toMatchObject({ title: "Wash a plush", handle: "wash-a-plush", isPublished: false, body: "<p>Body</p>" });
    expect(made.metafields["global.description_tag"]).toBe("How to wash a plush.");
    expect(await article(id)).toMatchObject({
      status: "published",
      wpPostId: made.id,
      wpPostUrl: "https://shop.example/blogs/news/wash-a-plush",
      wpPostStatus: "draft",
      publishNote: "HUI saved this as a hidden blog post. Shopify lists it under Content → Blog posts, where you can make it visible.",
    });
  });

  it("publishes to the blog chosen in Edit, by its 12-digit id", async () => {
    shop.addBlog({ id: 109876543210, title: "Plush care", handle: "plush-care" });
    const id = await addArticle("publishing", { categoryId: 109_876_543_210 });
    expect(await publishArticle(db, id, c)).toBe("published");
    expect(shop.articles()[0].blog).toBe("plush-care");
    expect((await article(id)).wpPostUrl).toBe("https://shop.example/blogs/plush-care/wash-a-plush");
  });

  it("a visible publish has no note", async () => {
    await db.update(sites).set({ articlePublishStatus: "publish" }).where(eq(sites.id, siteId));
    const id = await addArticle("publishing");
    expect(await publishArticle(db, id, c)).toBe("published");
    expect(shop.articles()[0].isPublished).toBe(true);
    expect(await article(id)).toMatchObject({ wpPostStatus: "publish", publishNote: null });
  });

  it("a retry adopts the article the first attempt created", async () => {
    // Shopify saves the article, then the reply is an INTERNAL_SERVER_ERROR with no data.
    shop.store.lostReplies.HuiArticleCreate = 1;
    const id = await addArticle("ready");
    await startPublishing(db, siteId, id);
    await expect(publishArticle(db, id, c)).rejects.toMatchObject({ transient: true });
    expect(shop.articles()).toHaveLength(1);
    expect((await article(id)).status).toBe("publishing");

    expect(await publishArticle(db, id, c)).toBe("published");
    expect(shop.articles()).toHaveLength(1);
    expect(creates()).toHaveLength(1);
    const [made] = shop.articles();
    expect(await article(id)).toMatchObject({ status: "published", wpPostId: made.id, wpPostUrl: "https://shop.example/blogs/news/wash-a-plush" });
    expect(made.metafields["global.description_tag"]).toBe("How to wash a plush.");
  });

  it("a retry adopts the article the first attempt created under Shopify's numbered handle", async () => {
    // The merchant's own older article holds the slug, so Shopify gives HUI's article `-1`; the reply is lost.
    shop.addObject({ type: "article", id: 71, handle: "wash-a-plush", blog: "news", title: "Wash a plush", createdAt: "2025-01-01T00:00:00Z" });
    shop.store.lostReplies.HuiArticleCreate = 1;
    const id = await addArticle("ready");
    await startPublishing(db, siteId, id);
    await expect(publishArticle(db, id, c)).rejects.toMatchObject({ transient: true });
    expect(shop.articles()).toHaveLength(2);

    expect(await publishArticle(db, id, c)).toBe("published");
    expect(creates()).toHaveLength(1);
    expect(shop.articles()).toHaveLength(2);
    const made = shop.articles().find((a) => a.id !== 71)!;
    expect(made.handle).toBe("wash-a-plush-1");
    expect(await article(id)).toMatchObject({ wpPostId: made.id, wpPostUrl: "https://shop.example/blogs/news/wash-a-plush-1" });
  });

  it("a merchant's older article with the same handle is never adopted", async () => {
    shop.addObject({ type: "article", id: 71, handle: "wash-a-plush", blog: "news", title: "Wash a plush", createdAt: "2025-01-01T00:00:00Z" });
    const id = await addArticle("ready");
    await startPublishing(db, siteId, id);
    expect(await publishArticle(db, id, c)).toBe("published");
    expect(creates()).toHaveLength(1);
    const row = await article(id);
    expect(row.wpPostId).not.toBe(71);
    expect(row.wpPostUrl).toBe("https://shop.example/blogs/news/wash-a-plush-1");
    expect(shop.store.objects.get("gid://shopify/Article/71")).toMatchObject({ handle: "wash-a-plush", metafields: {} });
  });

  it("article created but meta failed stays published with the partial note, and Retry writes only the metafield", async () => {
    shop.store.userErrors.HuiMetafieldsSet = [{ field: ["metafields"], message: "Metafields are locked" }];
    const id = await addArticle("publishing");
    expect(await publishArticle(db, id, c)).toBe("partial");
    expect(await article(id)).toMatchObject({ status: "published", publishNote: PARTIAL_PUBLISH_COPY });

    delete shop.store.userErrors.HuiMetafieldsSet;
    const before = shop.graphqlCalls().length;
    expect(await retryPublishMeta(db, id, c)).toBe("published");
    const sent = shop.graphqlCalls().slice(before).filter((call) => /^\s*mutation\b/.test(call.document ?? ""));
    expect(sent.map((call) => call.operation)).toEqual(["HuiMetafieldsSet"]);
    expect(creates()).toHaveLength(1);
    expect(shop.articles()[0].metafields["global.description_tag"]).toBe("How to wash a plush.");
    // Still hidden: the hidden note comes back once the partial one is cleared.
    expect((await article(id)).publishNote).toBe(publishCopy("shopify").hidden);
  });

  it("unpublish returns the article to ready with the hidden-copy note", async () => {
    const id = await addArticle("publishing");
    await publishArticle(db, id, c);
    const [made] = shop.articles();
    expect(await unpublishArticle(db, id, c)).toBe("unpublished");
    expect(made).toMatchObject({ isPublished: false, handle: `wash-a-plush-removed-${made.id}` });
    expect(shop.articles()).toHaveLength(1);
    expect(shop.graphqlCalls().some((call) => /articleDelete/.test(call.document ?? ""))).toBe(false);
    expect(await article(id)).toMatchObject({
      status: "ready",
      wpPostId: null,
      wpPostUrl: null,
      publishNote: "Hidden in Shopify. The hidden copy stays under Content → Blog posts; delete it there if you don't want it.",
    });
  });

  it("unpublish of an article deleted in Shopify says it was already removed", async () => {
    const id = await addArticle("published", { wpPostId: 1_072_830_519_999, wpPostStatus: "draft" });
    expect(await unpublishArticle(db, id, c)).toBe("was_gone");
    expect((await article(id)).publishNote).toBe(publishCopy("shopify").gone);
  });

  it("a 13-digit article id survives the round trip to the database", async () => {
    const id = await addArticle("publishing");
    await publishArticle(db, id, c);
    const [made] = shop.articles();
    expect(String(made.id)).toHaveLength(13);
    const row = await article(id);
    expect(row.wpPostId).toBe(made.id);
    expect(typeof row.wpPostId).toBe("number");
    expect(await unpublishArticle(db, id, c)).toBe("unpublished");
    expect(shop.graphqlCalls().find((call) => call.operation === "HuiArticleHide")!.variables!.id).toBe(`gid://shopify/Article/${made.id}`);
  });
});

describe("the Shopify plan gate", () => {
  beforeEach(async () => {
    await linkStore("none");
  });

  it("an article is not published to an unpaid store", async () => {
    let created = 0;
    const { c, writes } = shopify({
      createPost: async () => {
        created += 1;
        return { id: 900, link: "https://shop.example/blogs/news/wash-a-plush", status: "draft" };
      },
      findPostBySlug: async () => {
        throw new Error("Shopify was called");
      },
    });
    const id = await addArticle("publishing");
    expect(await publishArticle(db, id, c)).toBe("failed");
    expect(created).toBe(0);
    expect(writes).toEqual([]);
    expect(await article(id)).toMatchObject({ status: "ready", error: publishCopy("shopify").planNeeded, wpPostId: null });
  });

  it("a card-billed account's article is not published to the store and says to move the plan", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "year" });
    const { c, writes } = shopify({
      createPost: async () => {
        throw new Error("Shopify was called");
      },
    });
    const id = await addArticle("publishing");
    expect(await publishArticle(db, id, c)).toBe("failed");
    expect(writes).toEqual([]);
    expect(await article(id)).toMatchObject({ status: "ready", error: publishCopy("shopify").movePlan, wpPostId: null });
    expect(publishCopy("shopify").movePlan).toBe("Your plan is billed by card. Move it to Shopify in Settings to publish this, then try again.");
  });

  it("a store HUI was removed from says to reconnect, not to choose a plan", async () => {
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: "gone.myshopify.com", shopName: "Gone", plan: "pro", interval: "month", endsAt: new Date("2099-01-01T00:00:00Z") });
    await db.update(shopifyInstallations).set({ status: "uninstalled" });
    const { c, writes } = shopify();
    const id = await addArticle("publishing");
    expect(await publishArticle(db, id, c)).toBe("failed");
    expect(writes).toEqual([]);
    expect(await article(id)).toMatchObject({ status: "ready", error: publishCopy("shopify").notConnected });
  });

  it("Retry meta waits for the store's plan", async () => {
    const id = await addArticle("published", { wpPostId: 900, wpPostUrl: "https://shop.example/blogs/news/wash-a-plush", publishNote: PARTIAL_PUBLISH_COPY });
    const { c, writes } = shopify();
    expect(await retryPublishMeta(db, id, c)).toBe("partial");
    expect(writes).toEqual([]);
    expect(await article(id)).toMatchObject({ status: "published", publishNote: PARTIAL_PUBLISH_COPY, error: publishCopy("shopify").planNeeded });
  });

  it("an unpaid store can still take HUI's article out of view", async () => {
    const id = await addArticle("published", { wpPostId: 900, wpPostUrl: "https://shop.example/blogs/news/wash-a-plush", wpPostStatus: "publish" });
    const { c } = shopify({ trashPost: async () => "trashed" });
    expect(await unpublishArticle(db, id, c)).toBe("unpublished");
  });
});

describe("startPublishing", () => {
  it("moves only a ready article to publishing", async () => {
    const ready = await addArticle("ready", { error: "old" });
    expect(await startPublishing(db, siteId, ready)).toBe(true);
    expect(await article(ready)).toMatchObject({ status: "publishing", error: null });
    expect(await startPublishing(db, siteId, ready)).toBe(false);
  });
});

describe("publishArticle", () => {
  it("publishes and sets the meta description", async () => {
    const { wp, c } = wordpress();
    const id = await addArticle("publishing");
    expect(await publishArticle(db, id, c)).toBe("published");
    const row = await article(id);
    const post = wp.state.posts.get(row.wpPostId!)!;
    expect(post).toMatchObject({ title: "Wash a plush", content: "<p>Body</p>", slug: "wash-a-plush", excerpt: "How to wash a plush.", status: "draft" });
    expect(row).toMatchObject({ status: "published", wpPostUrl: wp.linkOf(post), publishNote: null, error: null });
    expect(wp.state.meta.get(post.id)!.meta_description).toBe("How to wash a plush.");
  });

  it("uses the site's publish setting and the chosen category", async () => {
    const { wp, c } = wordpress();
    await db.update(sites).set({ articlePublishStatus: "publish" }).where(eq(sites.id, siteId));
    wp.state.categories.set(4, "Care");
    const id = await addArticle("publishing", { categoryId: 4 });
    await publishArticle(db, id, c);
    expect(wp.state.posts.get((await article(id)).wpPostId!)).toMatchObject({ status: "publish", categories: [4] });
  });

  it("skips the meta description when the site has nothing to write it to", async () => {
    const { wp, c } = wordpress({ pluginVersion: null, seoPlugin: null });
    const id = await addArticle("publishing");
    expect(await publishArticle(db, id, c)).toBe("published");
    expect(wp.writes().filter((w) => w.path.includes("/hui/v1/meta"))).toHaveLength(0);
    expect((await article(id)).publishNote).toBeNull();
  });

  it("post created but meta failed stays published with the partial note", async () => {
    const { wp, c } = wordpress();
    wp.setIntercept((call) => (call.method === "POST" && call.path.includes("/hui/v1/meta") ? wp.wpError(400, "hui_bad", "No") : undefined));
    const id = await addArticle("publishing");
    expect(await publishArticle(db, id, c)).toBe("partial");
    const row = await article(id);
    expect(row).toMatchObject({ status: "published", publishNote: PARTIAL_PUBLISH_COPY });
    expect(wp.state.posts.has(row.wpPostId!)).toBe(true);
  });

  it("create failure returns to ready with the error", async () => {
    const { wp, c } = wordpress();
    wp.state.caps.edit_posts = false;
    const id = await addArticle("publishing");
    expect(await publishArticle(db, id, c)).toBe("failed");
    expect(await article(id)).toMatchObject({ status: "ready", error: FORBIDDEN_MESSAGE, wpPostId: null, wpPostUrl: null });
  });

  it("throws a transient create failure for the task to retry, leaving the article publishing", async () => {
    const { wp, c } = wordpress();
    wp.setIntercept((call) => (call.method === "POST" && call.path === "/wp-json/wp/v2/posts" ? wp.wpError(503, "down", "Down") : undefined));
    const id = await addArticle("publishing");
    await expect(publishArticle(db, id, c)).rejects.toMatchObject({ transient: true });
    expect((await article(id)).status).toBe("publishing");
  });

  it("does nothing unless the article is publishing", async () => {
    const { wp, c } = wordpress();
    const id = await addArticle("ready");
    expect(await publishArticle(db, id, c)).toBe("failed");
    expect(wp.calls).toHaveLength(0);
    expect((await article(id)).status).toBe("ready");
  });

  it("a site without a working WordPress connection goes back to ready and says so", async () => {
    const id = await addArticle("publishing");
    expect(await publishArticle(db, id, manualConnector(async () => null))).toBe("failed");
    expect(await article(id)).toMatchObject({ status: "ready", error: PUBLISH_COPY.notConnected });
  });

  it("never stores a post link that isn't http(s)", async () => {
    const { wp, c } = wordpress();
    wp.setIntercept((call) => (call.method === "POST" && call.path === "/wp-json/wp/v2/posts" ? wp.json(201, { id: 77, link: "javascript:alert(1)" }) : undefined));
    const id = await addArticle("publishing");
    await publishArticle(db, id, c);
    expect(await article(id)).toMatchObject({ status: "published", wpPostId: 77, wpPostUrl: null });
  });
});

describe("publishArticle never duplicates a post", () => {
  /** WordPress stores the post, then the reply is lost (`answer`: a 503, or a dropped connection). */
  function loseCreateReply(wp: ReturnType<typeof wordpress>["wp"], answer: "503" | "throw") {
    wp.setIntercept((call) => {
      if (call.method !== "POST" || call.path !== "/wp-json/wp/v2/posts") return undefined;
      wp.addPost({ id: 900, slug: String(call.body!.slug), title: String(call.body!.title), status: "draft", dateGmt: new Date().toISOString().slice(0, 19) });
      wp.setIntercept(null);
      if (answer === "throw") throw new Error("socket hang up");
      return wp.wpError(503, "down", "Down");
    });
  }

  it("a retry adopts the post an attempt created whose reply was lost", async () => {
    const { wp, c } = wordpress();
    loseCreateReply(wp, "503");
    const id = await addArticle("ready");
    await startPublishing(db, siteId, id);
    await expect(publishArticle(db, id, c)).rejects.toMatchObject({ transient: true });
    expect(await publishArticle(db, id, c)).toBe("published");
    expect(wp.state.posts.size).toBe(1);
    expect(await article(id)).toMatchObject({ status: "published", wpPostId: 900, wpPostUrl: wp.linkOf(wp.state.posts.get(900)!), wpPostStatus: "draft", publishStartedAt: null });
    expect(wp.state.meta.get(900)!.meta_description).toBe("How to wash a plush.");
  });

  it("re-approving after a publish that gave up adopts the post too", async () => {
    const { wp, c } = wordpress();
    loseCreateReply(wp, "throw");
    const id = await addArticle("ready");
    await startPublishing(db, siteId, id, new Date(Date.now() - 20 * 60_000));
    await expect(publishArticle(db, id, c)).rejects.toMatchObject({ transient: true });
    await abandonPublish(db, id, "publish");
    expect((await article(id)).status).toBe("ready");
    expect(await startPublishing(db, siteId, id)).toBe(true);
    expect(await publishArticle(db, id, c)).toBe("published");
    expect(wp.state.posts.size).toBe(1);
    expect((await article(id)).wpPostId).toBe(900);
  });

  it("never adopts a post with another title, or one older than this publish", async () => {
    const { wp, c } = wordpress();
    wp.addPost({ id: 800, slug: "wash-a-plush", title: "Someone else's post", status: "publish", dateGmt: new Date().toISOString().slice(0, 19) });
    wp.addPost({ id: 801, slug: "wash-a-plush", title: "Wash a plush", status: "publish", dateGmt: "2025-01-01T00:00:00" });
    const id = await addArticle("ready");
    await startPublishing(db, siteId, id);
    await publishArticle(db, id, c);
    const row = await article(id);
    expect([800, 801]).not.toContain(row.wpPostId);
    expect(wp.state.posts.size).toBe(3);
  });
});

describe("retryPublishMeta", () => {
  it("retry_meta writes only the meta", async () => {
    const { wp, c } = wordpress();
    const post = wp.addPost({ id: 40, slug: "wash-a-plush" });
    const id = await addArticle("published", { wpPostId: 40, wpPostUrl: wp.linkOf(post), publishNote: PARTIAL_PUBLISH_COPY });
    expect(await retryPublishMeta(db, id, c)).toBe("published");
    expect(wp.writes().map((w) => `${w.method} ${w.path}`)).toEqual(["POST /wp-json/hui/v1/meta/40"]);
    expect(wp.state.meta.get(40)!.meta_description).toBe("How to wash a plush.");
    expect(await article(id)).toMatchObject({ status: "published", publishNote: null });
  });

  it("keeps the note when the meta write fails again", async () => {
    const { wp, c } = wordpress();
    const post = wp.addPost({ id: 40, slug: "wash-a-plush" });
    wp.setIntercept((call) => (call.method === "POST" && call.path.includes("/hui/v1/meta") ? wp.wpError(400, "hui_bad", "No") : undefined));
    const id = await addArticle("published", { wpPostId: 40, wpPostUrl: wp.linkOf(post), publishNote: PARTIAL_PUBLISH_COPY });
    expect(await retryPublishMeta(db, id, c)).toBe("partial");
    expect((await article(id)).publishNote).toBe(PARTIAL_PUBLISH_COPY);
  });
});

describe("unpublishArticle", () => {
  it("moves the post to the trash and the article back to ready", async () => {
    const { wp, c } = wordpress();
    const post = wp.addPost({ id: 40, slug: "wash-a-plush" });
    const id = await addArticle("published", { wpPostId: 40, wpPostUrl: wp.linkOf(post), publishNote: PARTIAL_PUBLISH_COPY });
    expect(await unpublishArticle(db, id, c)).toBe("unpublished");
    expect(wp.state.posts.get(40)!.status).toBe("trash");
    expect(await article(id)).toMatchObject({ status: "ready", wpPostId: null, wpPostUrl: null, publishNote: null, error: null });
  });

  it("unpublish of a post already deleted in WordPress marks it ready with the note", async () => {
    const { c } = wordpress();
    const id = await addArticle("published", { wpPostId: 40, wpPostUrl: "https://shop.example/wash-a-plush/" });
    expect(await unpublishArticle(db, id, c)).toBe("was_gone");
    expect(await article(id)).toMatchObject({ status: "ready", wpPostId: null, wpPostUrl: null, publishNote: PUBLISH_COPY.gone });
  });

  it("says so when the owner had changed the post's status in WordPress, and still trashes it", async () => {
    const { wp, c } = wordpress();
    wp.addPost({ id: 40, slug: "wash-a-plush", status: "private" });
    const id = await addArticle("published", { wpPostId: 40, wpPostStatus: "publish" });
    expect(await unpublishArticle(db, id, c)).toBe("unpublished");
    expect(wp.state.posts.get(40)!.status).toBe("trash");
    expect(await article(id)).toMatchObject({ status: "ready", wpPostId: null, publishNote: changedPostNote("private") });
    expect(changedPostNote("private")).toBe("This post had been changed in WordPress (it was private). HUI moved it to the trash.");
  });

  it("a post already in the trash (an earlier reply was lost) counts as gone", async () => {
    const { wp, c } = wordpress();
    wp.addPost({ id: 40, slug: "wash-a-plush", status: "trash" });
    const id = await addArticle("published", { wpPostId: 40, wpPostStatus: "draft" });
    expect(await unpublishArticle(db, id, c)).toBe("was_gone");
    expect(wp.writes()).toHaveLength(0);
    expect((await article(id)).publishNote).toBe(PUBLISH_COPY.gone);
  });

  it("a refused trash keeps the article published with the error", async () => {
    const { wp, c } = wordpress();
    wp.addPost({ id: 40, slug: "wash-a-plush" });
    wp.setIntercept((call) => (call.method === "DELETE" ? wp.wpError(403, "rest_cannot_delete", "No") : undefined));
    const id = await addArticle("published", { wpPostId: 40 });
    expect(await unpublishArticle(db, id, c)).toBe("failed");
    expect(await article(id)).toMatchObject({ status: "published", wpPostId: 40, error: FORBIDDEN_MESSAGE });
  });
});

describe("abandonPublish", () => {
  it("a publish that never finished goes back to ready; an unpublish stays published with an error", async () => {
    const publishing = await addArticle("publishing");
    await abandonPublish(db, publishing, "publish");
    expect(await article(publishing)).toMatchObject({ status: "ready", error: PUBLISH_COPY.failed });

    const published = await addArticle("published", { wpPostId: 40 });
    await abandonPublish(db, published, "unpublish");
    expect(await article(published)).toMatchObject({ status: "published", wpPostId: 40, error: PUBLISH_COPY.unpublishFailed });
  });
});

describe("Shopify copy for gave-up publishes", () => {
  beforeEach(async () => {
    await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
  });

  it("abandonPublish stores the Shopify copy", async () => {
    const publishing = await addArticle("publishing");
    await abandonPublish(db, publishing, "publish");
    expect(await article(publishing)).toMatchObject({ status: "ready", error: publishCopy("shopify").failed });
    const published = await addArticle("published", { wpPostId: 900 });
    await abandonPublish(db, published, "unpublish");
    expect((await article(published)).error).toBe(publishCopy("shopify").unpublishFailed);
  });

  it("reapStuckPublishing stores the Shopify copy for a Shopify site", async () => {
    const now = new Date("2027-01-15T12:00:00Z");
    const stuck = await addArticle("publishing", { updatedAt: new Date(now.getTime() - 31 * 60_000) });
    expect(await reapStuckPublishing(db, now)).toEqual([stuck]);
    expect(await article(stuck)).toMatchObject({ status: "ready", error: publishCopy("shopify").stuck });
  });
});

describe("reapStuckPublishing", () => {
  it("returns articles stuck publishing for 30 minutes to ready", async () => {
    const now = new Date("2027-01-15T12:00:00Z");
    const stuck = await addArticle("publishing", { updatedAt: new Date(now.getTime() - 31 * 60_000) });
    const fresh = await addArticle("publishing", { updatedAt: new Date(now.getTime() - 5 * 60_000) });
    expect(await reapStuckPublishing(db, now)).toEqual([stuck]);
    expect(await article(stuck)).toMatchObject({ status: "ready", error: PUBLISH_COPY.stuck });
    expect((await article(fresh)).status).toBe("publishing");
  });
});

describe("manual sites", () => {
  it("mark as published and mark as unpublished, never for a WordPress post", async () => {
    const id = await addArticle("ready");
    expect(await markPublishedManually(db, siteId, id)).toBe(true);
    expect((await article(id)).status).toBe("published");
    expect(await markUnpublishedManually(db, siteId, id)).toBe(true);
    expect((await article(id)).status).toBe("ready");

    const onWp = await addArticle("published", { wpPostId: 40 });
    expect(await markUnpublishedManually(db, siteId, onWp)).toBe(false);
    expect((await article(onWp)).status).toBe("published");
  });
});
