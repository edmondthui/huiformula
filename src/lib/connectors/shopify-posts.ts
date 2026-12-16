/**
 * Blog articles on a Shopify store (an approved HUI article), the post half of the Shopify
 * connector: `categoryOptions` lists the store's blogs, `createPost` creates the article in the
 * chosen (or first) blog, `findPostBySlug` finds one an earlier attempt created, `postStatus`
 * reads its visibility and `trashPost` hides it.
 *
 * HUI never deletes store content: unpublishing an article HUI published hides it (and moves its
 * handle aside) by the id HUI stored for it; it is never deleted, and no other article is touched.
 *
 * Each GraphQL document is a named constant; nothing here selects customers, orders or comments.
 */
import type { ShopifyConn } from "./shopify";
import { escapeHtml } from "./content";
import { sanitizePlainText, sanitizeSlug } from "./sanitize";
import { gidTail, refuseUserErrors, SHOPIFY_HANDLE_RE, SHOPIFY_UNEXPECTED_MESSAGE, type ShopifyClient } from "./shopify-client";
import { ConnectorError, type Connector, type NewPost } from "./types";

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

/**
 * Articles with one of the handles asked for (each quoted, so the search can't widen to a
 * prefix); only the slug itself and Shopify's numbered `<slug>-<n>` are used.
 */
export const ARTICLES_BY_SLUG = `query HuiArticlesBySlug($query: String!) {
  articles(first: 50, query: $query) { nodes { id handle title createdAt blog { handle } } }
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

const UNEXPECTED = SHOPIFY_UNEXPECTED_MESSAGE;
const HANDLE_RE = SHOPIFY_HANDLE_RE;
/** An article id HUI can't have stored (not a positive safe integer): the same copy as an unmapped page. */
const UNMAPPED = "This page isn't matched to a Shopify product, collection, page or blog post.";
const NO_BLOG = "This store has no blog yet. Add one in Shopify under Content → Blog posts.";
const UNSAFE_ARTICLE = "HUI won't publish this title or slug because it would have to change it. Edit the article, then approve it again.";
/** Shopify's limit on an article title. */
const ARTICLE_TITLE_MAX = 255;
/** Shopify's limit on a handle. */
const HANDLE_MAX = 255;
/**
 * `articleCreate` with a handle already taken in the blog saves the article as `<slug>-1`,
 * `<slug>-2`, …: the numbered handles a lost-reply retry also looks for.
 */
const NUMBERED_HANDLES = 9;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const articleGid = (id: number) => `gid://shopify/Article/${id}`;
const blogGid = (id: number) => `gid://shopify/Blog/${id}`;

export type ShopifyPosts = Required<Pick<Connector, "categoryOptions" | "createPost" | "findPostBySlug" | "postStatus" | "trashPost">>;

export function shopifyPosts(conn: Pick<ShopifyConn, "primaryHost" | "shopName">, client: ShopifyClient): ShopifyPosts {
  /** `https://<primary host>/blogs/<blog>/<article>`, from the handles Shopify gave. */
  const articleLink = (blog: string, handle: string) =>
    `https://${conn.primaryHost.toLowerCase()}/blogs/${encodeURIComponent(blog)}/${encodeURIComponent(handle)}`;

  const articleId = (id: number): string => {
    if (!Number.isSafeInteger(id) || id <= 0) throw new ConnectorError(UNMAPPED);
    return articleGid(id);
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
    if (id === null || article.id !== articleGid(id) || blog === null) throw new ConnectorError(UNEXPECTED);
    return { id, link: articleLink(blog, article.handle), status: article.isPublished ? "publish" : "draft" };
  }

  async function findPostBySlug(slug: string): Promise<{ id: number; link: string; title: string; dateGmt: Date | null }[]> {
    // A slug that isn't a handle could change the meaning of the search: nothing can match it.
    if (!HANDLE_RE.test(slug)) return [];
    // The slug, then the handles Shopify gives when it is taken. The title and creation time
    // (checked by the caller) keep anyone else's article from being adopted.
    const handles = [slug, ...Array.from({ length: NUMBERED_HANDLES }, (_, i) => `${slug}-${i + 1}`)];
    const query = handles.map((h) => `handle:"${h}"`).join(" OR ");
    const data = await client.query<{ articles?: unknown }>(ARTICLES_BY_SLUG, { query });
    if (!isRecord(data.articles) || !Array.isArray(data.articles.nodes)) throw new ConnectorError(UNEXPECTED);
    const found = data.articles.nodes.flatMap((n) => {
      if (!isRecord(n) || typeof n.handle !== "string" || typeof n.id !== "string" || typeof n.title !== "string") return [];
      const rank = handles.indexOf(n.handle);
      if (rank < 0) return [];
      if (!isRecord(n.blog) || typeof n.blog.handle !== "string") return [];
      const id = gidTail(n.id);
      if (id === null || n.id !== articleGid(id)) return [];
      const created = typeof n.createdAt === "string" ? new Date(n.createdAt) : null;
      const dateGmt = created && !Number.isNaN(created.getTime()) ? created : null;
      return [{ rank, post: { id, link: articleLink(n.blog.handle, n.handle), title: n.title, dateGmt } }];
    });
    // The exact handle first, then the lowest number.
    return found.sort((a, b) => a.rank - b.rank).map((f) => f.post);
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
   * Hides HUI's article and moves its handle to `<handle>-removed-<id>` (the handle cut to fit
   * 255 characters), so the slug is free for a new publish and the old address stops showing it.
   * Never `articleDelete`: the hidden copy stays for the owner. A handle Shopify refuses fails
   * with its message, once.
   */
  async function trashPost(id: number): Promise<"trashed" | "gone"> {
    const state = await articleState(id);
    if (state === null) return "gone";
    const suffix = `-removed-${id}`;
    // Already hidden by an earlier attempt whose reply was lost.
    if (!state.isPublished && state.handle.endsWith(suffix)) return "trashed";
    // Cut (by character) so the moved handle stays within Shopify's limit, or Unpublish would fail.
    const kept = Array.from(state.handle).slice(0, HANDLE_MAX - suffix.length).join("");
    const handle = state.handle.endsWith(suffix) ? state.handle : `${kept}${suffix}`;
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

  return { categoryOptions, createPost, findPostBySlug, postStatus, trashPost };
}
