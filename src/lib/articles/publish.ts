/**
 * Publishing an approved article (plan 7): Approve moves `ready` → `publishing`, the
 * `publish-article` task creates the post (a WordPress post or a Shopify blog article) and sets its
 * meta description, and the article becomes `published`. Unpublish moves a WordPress post to the
 * trash and the article back to `ready` (the article stays `published` until that has happened).
 * Sites HUI can't publish to are marked published (and unpublished) by the owner.
 *
 * On Shopify the post is a blog article: one published hidden carries the `hidden` note, and
 * Unpublish hides the article (never deletes it) and leaves the `unpublished` note saying where
 * the hidden copy is.
 *
 * A Shopify publish (and Retry meta) needs the account's plan billed through Shopify, or a beta
 * owner (`shopifyWriteBlock`), checked before anything is sent to Shopify; a plan billed by card
 * gets the move-plan copy. Unpublish is not
 * gated: it only takes HUI's own article out of view.
 *
 * Every state change is a guarded UPDATE on the status it expects, so a late or duplicate task
 * run changes nothing. Errors shown to the owner are the platform's (already fixed or scrubbed by the
 * client) scrubbed again of the site's secrets, or fixed copy. Nothing here logs article text.
 */
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import { sanitizeError } from "@/lib/ai/providers";
import { shopifyWriteBlock, type ShopifyWriteBlock } from "@/lib/billing/entitlement";
import { markConnectionError, secretsFor } from "@/lib/connectors/connections";
import { connectionAuthMessage, writePlatformOf, type WritePlatform } from "@/lib/connectors/platform-copy";
import { sanitizeSectionHtml } from "@/lib/connectors/sanitize";
import { ConnectorError, type Connector } from "@/lib/connectors/types";
import type { Db } from "@/lib/db/client";
import { articles, connections, sites } from "@/lib/db/schema";
import type { ChangeTarget } from "@/lib/queue/types";
import { changedPostNote, publishCopy } from "./copy";
import { PARTIAL_PUBLISH_COPY } from "./types";

/** A `publishing` article untouched this long is given back to the owner (the task retries for a few minutes at most). */
export const PUBLISH_STUCK_AFTER_MS = 30 * 60_000;
const MAX_ERROR = 300;
/** Clock skew allowed between HUI and the platform (WordPress or Shopify) when adopting a post an earlier attempt created. */
export const ADOPT_SKEW_MS = 5 * 60_000;

export type PublishAction = "publish" | "unpublish" | "retry_meta";

/** `link` when it is an http(s) URL; null otherwise (never stored, never rendered as a link). */
export function httpUrl(link: string | null | undefined): string | null {
  if (!link) return null;
  try {
    const url = new URL(link);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Why a Shopify publish is refused: no plan, a card plan that must move to Shopify first, or a store HUI was removed from. */
function planBlockedCopy(platform: WritePlatform, block: ShopifyWriteBlock): string {
  const copy = publishCopy(platform);
  if (block === "store_removed") return copy.notConnected;
  return (block === "move_from_stripe" ? copy.movePlan : copy.planNeeded) ?? copy.failed;
}

/** A refusal as the owner sees it: scrubbed of the site's password, one line, bounded. A rejected login marks the connection. */
async function shownError(db: Db, siteId: string, platform: WritePlatform, err: ConnectorError, fallback: string): Promise<string> {
  if (err.authFailed) await markConnectionError(db, siteId, connectionAuthMessage(platform));
  const clean = sanitizeError(err.message, await secretsFor(db, siteId)).replace(/\s+/g, " ").trim().slice(0, MAX_ERROR);
  return clean || fallback;
}

/**
 * Approve (WordPress or Shopify): `ready` → `publishing`. False when the article isn't ready (a double submit,
 * another tab). `publishStartedAt` keeps the first attempt's time until a publish succeeds, so a
 * re-approve after a failed or stuck publish still finds the post that attempt may have created.
 */
export async function startPublishing(db: Db, siteId: string, articleId: string, now = new Date()): Promise<boolean> {
  const rows = await db
    .update(articles)
    .set({ status: "publishing", error: null, publishStartedAt: sql`coalesce(${articles.publishStartedAt}, ${now.toISOString()}::timestamptz)`, updatedAt: now })
    .where(and(eq(articles.id, articleId), eq(articles.siteId, siteId), eq(articles.status, "ready")))
    .returning({ id: articles.id });
  return rows.length > 0;
}

type MetaOutcome = "written" | "failed";

/**
 * Writes the meta description of a post HUI created, when the site has somewhere to write it
 * (the HUI plugin with meta support); with nothing to write to it is skipped and the excerpt
 * carries the summary. `retryTransient`: a transient failure is thrown for the task to retry.
 */
async function writeMeta(
  db: Db,
  siteId: string,
  connector: Connector,
  platform: WritePlatform,
  post: { id: number; url: string },
  meta: string,
  retryTransient: boolean,
): Promise<MetaOutcome> {
  const target: ChangeTarget = { url: post.url, objectType: platform === "shopify" ? "article" : "post", objectId: post.id };
  if (!connector.write || !connector.supports("meta_description", target)) return "written";
  try {
    await connector.write("meta_description", target, meta);
    return "written";
  } catch (err) {
    if (retryTransient && err instanceof ConnectorError && err.transient) throw err;
    if (err instanceof ConnectorError && err.authFailed) await markConnectionError(db, siteId, connectionAuthMessage(platform));
    console.warn("publish: meta description not written", err instanceof Error ? err.name : "unknown");
    return "failed";
  }
}

/** The note on a published article: a hidden Shopify article says where to find it; otherwise none. */
function postedNote(platform: WritePlatform, postStatus: string | null): string | null {
  return postStatus === "draft" ? publishCopy(platform).hidden : null;
}

async function markPartial(db: Db, articleId: string): Promise<void> {
  await db
    .update(articles)
    .set({ publishNote: PARTIAL_PUBLISH_COPY, updatedAt: new Date() })
    .where(and(eq(articles.id, articleId), eq(articles.status, "published")));
}

/**
 * The post an earlier attempt of this publish created: same slug, same title, dated no earlier than
 * the publish began (less clock skew). Null when there is none, or the site can't be searched: a
 * refused search (not a transient one) doesn't block publishing.
 */
async function adoptablePost(
  connector: Connector,
  slug: string,
  title: string,
  startedAt: Date | null,
): Promise<{ id: number; link: string } | null> {
  if (!connector.findPostBySlug) return null;
  const since = (startedAt ?? new Date()).getTime() - ADOPT_SKEW_MS;
  try {
    const posts = await connector.findPostBySlug(slug);
    return posts.find((p) => p.title === title && p.dateGmt !== null && p.dateGmt.getTime() >= since) ?? null;
  } catch (err) {
    if (err instanceof ConnectorError && !err.transient && !err.authFailed) {
      console.warn("publish: existing post search refused", err.name);
      return null;
    }
    throw err;
  }
}

/**
 * Creates the post for a `publishing` article (status from the site's "When you approve" setting,
 * the article's category or the platform's default blog/category), stores its id and link, marks it `published`,
 * then writes the meta description. A meta failure keeps it `published` with the partial note.
 * A refused create sends it back to `ready` with the error; a transient one is thrown (the task
 * retries, and gives the article back if it never succeeds). Anything but `publishing`: no-op.
 */
export async function publishArticle(db: Db, articleId: string, connector: Connector): Promise<"published" | "partial" | "failed"> {
  const [row] = await db
    .select({
      siteId: articles.siteId,
      status: articles.status,
      title: articles.title,
      metaDescription: articles.metaDescription,
      slug: articles.slug,
      html: articles.html,
      categoryId: articles.categoryId,
      publishStartedAt: articles.publishStartedAt,
      publishStatus: sites.articlePublishStatus,
    })
    .from(articles)
    .innerJoin(sites, eq(sites.id, articles.siteId))
    .where(eq(articles.id, articleId));
  if (!row || row.status !== "publishing") return "failed";

  const backToReady = async (error: string) => {
    await db
      .update(articles)
      .set({ status: "ready", error, updatedAt: new Date() })
      .where(and(eq(articles.id, articleId), eq(articles.status, "publishing")));
    return "failed" as const;
  };

  if (connector.platform === "manual" || !connector.createPost) return backToReady(publishCopy(writePlatformOf(connector)).notConnected);
  const platform = writePlatformOf(connector);
  const copy = publishCopy(platform);
  if (platform === "shopify") {
    const blocked = await shopifyWriteBlock(db, row.siteId);
    if (blocked) return backToReady(planBlockedCopy(platform, blocked));
  }
  const html = row.html ? sanitizeSectionHtml(row.html) : "";
  if (!row.title || !row.metaDescription || !row.slug || html.trim() === "") return backToReady(copy.incomplete);

  const status = row.publishStatus === "publish" ? "publish" : "draft";
  let made: { id: number; link: string; status?: string };
  try {
    // A post an earlier attempt created (its reply lost, or the run died before storing it) is
    // adopted, never created twice.
    made = (await adoptablePost(connector, row.slug, row.title, row.publishStartedAt)) ?? (await connector.createPost({
      title: row.title,
      html,
      slug: row.slug,
      excerpt: row.metaDescription,
      status,
      categoryId: row.categoryId,
    }));
  } catch (err) {
    if (err instanceof ConnectorError && !err.transient) return backToReady(await shownError(db, row.siteId, platform, err, copy.failed));
    throw err;
  }

  const now = new Date();
  const postStatus = made.status ?? status;
  const stored = await db
    .update(articles)
    .set({
      status: "published",
      wpPostId: made.id,
      wpPostUrl: httpUrl(made.link),
      wpPostStatus: postStatus,
      publishStartedAt: null,
      error: null,
      publishNote: postedNote(platform, postStatus),
      updatedAt: now,
    })
    .where(and(eq(articles.id, articleId), eq(articles.status, "publishing")))
    .returning({ id: articles.id });
  if (stored.length === 0) {
    // Given back to the owner meanwhile (stuck-publishing reaper): don't leave a post nobody tracks.
    try {
      await connector.trashPost?.(made.id);
    } catch (err) {
      console.warn("publish: untracked post not trashed", err instanceof Error ? err.name : "unknown");
    }
    return "failed";
  }

  if ((await writeMeta(db, row.siteId, connector, platform, { id: made.id, url: made.link }, row.metaDescription, false)) === "written") return "published";
  await markPartial(db, articleId);
  return "partial";
}

/**
 * Retry meta, after a partial publish: writes only the meta description of the existing post.
 * Success clears the note; a refusal keeps it; a transient failure is thrown for the task to retry.
 */
export async function retryPublishMeta(db: Db, articleId: string, connector: Connector): Promise<"published" | "partial" | "failed"> {
  const [row] = await db
    .select({
      siteId: articles.siteId,
      status: articles.status,
      wpPostId: articles.wpPostId,
      wpPostUrl: articles.wpPostUrl,
      wpPostStatus: articles.wpPostStatus,
      metaDescription: articles.metaDescription,
      publishNote: articles.publishNote,
    })
    .from(articles)
    .where(eq(articles.id, articleId));
  if (!row || row.status !== "published" || row.wpPostId === null) return "failed";
  if (row.publishNote !== PARTIAL_PUBLISH_COPY) return "published";
  if (!row.wpPostUrl || !row.metaDescription) return "partial";
  const platform = writePlatformOf(connector);
  const blocked = platform === "shopify" ? await shopifyWriteBlock(db, row.siteId) : null;
  if (blocked) {
    await db
      .update(articles)
      .set({ error: planBlockedCopy(platform, blocked), updatedAt: new Date() })
      .where(and(eq(articles.id, articleId), eq(articles.status, "published")));
    return "partial";
  }
  const outcome = await writeMeta(db, row.siteId, connector, platform, { id: row.wpPostId, url: row.wpPostUrl }, row.metaDescription, true);
  if (outcome === "failed") return "partial";
  await db
    .update(articles)
    .set({ publishNote: postedNote(platform, row.wpPostStatus), updatedAt: new Date() })
    .where(and(eq(articles.id, articleId), eq(articles.status, "published"), eq(articles.publishNote, PARTIAL_PUBLISH_COPY)));
  return "published";
}

/**
 * Unpublish: moves the WordPress post to the trash (a Shopify article is hidden instead), then
 * the article back to `ready` with the post cleared. A post already deleted or trashed in WordPress: `was_gone`, with a note saying so.
 * A post whose status the owner changed there (draft, private, …) is still trashed, with a note.
 * A refusal keeps the article `published` with the error; a transient failure is thrown.
 */
export async function unpublishArticle(db: Db, articleId: string, connector: Connector): Promise<"unpublished" | "was_gone" | "failed"> {
  const [row] = await db
    .select({ siteId: articles.siteId, status: articles.status, wpPostId: articles.wpPostId, wpPostStatus: articles.wpPostStatus })
    .from(articles)
    .where(eq(articles.id, articleId));
  if (!row || row.status !== "published" || row.wpPostId === null) return "failed";
  const postId = row.wpPostId;
  const stillPublished = and(eq(articles.id, articleId), eq(articles.status, "published"), eq(articles.wpPostId, postId));
  const keepPublished = async (error: string) => {
    await db.update(articles).set({ error, updatedAt: new Date() }).where(stillPublished);
    return "failed" as const;
  };

  if (connector.platform === "manual" || !connector.trashPost) return keepPublished(publishCopy(writePlatformOf(connector)).notConnected);
  const platform = writePlatformOf(connector);
  const copy = publishCopy(platform);
  let outcome: "trashed" | "gone";
  /** The status the owner gave the post in WordPress, when it isn't the one HUI published it with. */
  let changedTo: string | null = null;
  try {
    // Read it first: deleted or already in the trash (an earlier reply lost) counts as gone.
    const live = connector.postStatus ? await connector.postStatus(postId) : undefined;
    if (live === null || live === "trash") {
      outcome = "gone";
    } else {
      outcome = await connector.trashPost(postId);
      // A hidden Shopify article gets its own note below; the changed-status note is WordPress's.
      if (outcome === "trashed" && copy.unpublished === null && live !== undefined && row.wpPostStatus !== null && live !== row.wpPostStatus) changedTo = live;
    }
  } catch (err) {
    if (err instanceof ConnectorError && !err.transient) return keepPublished(await shownError(db, row.siteId, platform, err, copy.unpublishFailed));
    throw err;
  }
  await db
    .update(articles)
    .set({
      status: "ready",
      wpPostId: null,
      wpPostUrl: null,
      wpPostStatus: null,
      error: null,
      publishNote: outcome === "gone" ? copy.gone : changedTo !== null ? changedPostNote(changedTo) : copy.unpublished,
      updatedAt: new Date(),
    })
    .where(stillPublished);
  return outcome === "gone" ? "was_gone" : "unpublished";
}

/**
 * The task gave up (retries exhausted, crashed, aborted): a publish goes back to `ready` with
 * fixed copy; an unpublish stays `published` with fixed copy; a failed Retry meta keeps its note.
 */
export async function abandonPublish(db: Db, articleId: string, action: PublishAction): Promise<void> {
  const now = new Date();
  if (action === "publish" || action === "unpublish") {
    const [row] = await db.select({ siteId: articles.siteId }).from(articles).where(eq(articles.id, articleId));
    const copy = publishCopy(row ? await sitePlatform(db, row.siteId) : "wordpress");
    if (action === "publish") {
      await db
        .update(articles)
        .set({ status: "ready", error: copy.failed, updatedAt: now })
        .where(and(eq(articles.id, articleId), eq(articles.status, "publishing")));
    } else {
      await db
        .update(articles)
        .set({ error: copy.unpublishFailed, updatedAt: now })
        .where(and(eq(articles.id, articleId), eq(articles.status, "published")));
    }
  }
}

/** The platform a site's articles publish to; WordPress when there is no live Shopify connection. */
async function sitePlatform(db: Db, siteId: string): Promise<WritePlatform> {
  const [row] = await db.select({ platform: connections.platform }).from(connections).where(eq(connections.siteId, siteId));
  return row?.platform === "shopify" ? "shopify" : "wordpress";
}

/**
 * Articles left `publishing` for 30 minutes (the task never ran, or died without its failure
 * hook) go back to `ready`, with copy asking the owner to check the platform first: the post may
 * have been created before the run died. Returns the ids given back.
 */
export async function reapStuckPublishing(db: Db, now: Date): Promise<string[]> {
  const onShopify = sql`exists (select 1 from ${connections} where ${connections.siteId} = ${articles.siteId} and ${connections.platform} = 'shopify')`;
  const cutoff = lt(articles.updatedAt, new Date(now.getTime() - PUBLISH_STUCK_AFTER_MS));
  const given: string[] = [];
  for (const [platform, onPlatform] of [["shopify", onShopify], ["wordpress", sql`not ${onShopify}`]] as const) {
    const rows = await db
      .update(articles)
      .set({ status: "ready", error: publishCopy(platform).stuck, updatedAt: now })
      .where(and(eq(articles.status, "publishing"), cutoff, onPlatform))
      .returning({ id: articles.id });
    given.push(...rows.map((r) => r.id));
  }
  return given;
}

/** Mark as published (sites HUI can't publish to): `ready` → `published`, no WordPress post. */
export async function markPublishedManually(db: Db, siteId: string, articleId: string): Promise<boolean> {
  const rows = await db
    .update(articles)
    .set({ status: "published", error: null, publishNote: null, updatedAt: new Date() })
    .where(and(eq(articles.id, articleId), eq(articles.siteId, siteId), eq(articles.status, "ready"), isNull(articles.wpPostId)))
    .returning({ id: articles.id });
  return rows.length > 0;
}

/** Mark as unpublished: `published` → `ready`, only for an article HUI didn't post to WordPress (that one has Unpublish). */
export async function markUnpublishedManually(db: Db, siteId: string, articleId: string): Promise<boolean> {
  const rows = await db
    .update(articles)
    .set({ status: "ready", error: null, publishNote: null, updatedAt: new Date() })
    .where(and(eq(articles.id, articleId), eq(articles.siteId, siteId), eq(articles.status, "published"), isNull(articles.wpPostId)))
    .returning({ id: articles.id });
  return rows.length > 0;
}
