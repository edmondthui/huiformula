import { AbortTaskRunError, task } from "@trigger.dev/sdk";
import { eq } from "drizzle-orm";
import { abandonPublish, publishArticle, retryPublishMeta, unpublishArticle, type PublishAction } from "@/lib/articles/publish";
import { isRetryableError } from "@/lib/audit/pipeline";
import { connectorForSite } from "@/lib/connectors/registry";
import { ConnectorError } from "@/lib/connectors/types";
import { db } from "@/lib/db/client";
import { articles } from "@/lib/db/schema";

const MAX_ATTEMPTS = 3;

export interface PublishArticlePayload {
  articleId: string;
  action: PublishAction;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIONS: PublishAction[] = ["publish", "unpublish", "retry_meta"];
const validPayload = (p: unknown): p is PublishArticlePayload =>
  typeof p === "object" &&
  p !== null &&
  typeof (p as PublishArticlePayload).articleId === "string" &&
  UUID.test((p as PublishArticlePayload).articleId) &&
  ACTIONS.includes((p as PublishArticlePayload).action);

/**
 * Publishes an approved article to the site's WordPress, unpublishes it (post to the trash), or
 * retries its meta description after a partial publish. Runs on paused sites too: these are
 * decisions on an existing article. Triggered with `concurrencyKey: siteId`, one at a time per site.
 * Transient WordPress failures (and network/database blips) are retried; anything else ends the run.
 */
export const publishArticleTask = task({
  id: "publish-article",
  machine: "small-1x",
  maxDuration: 300,
  queue: { name: "publish-article", concurrencyLimit: 1 },
  retry: { maxAttempts: MAX_ATTEMPTS, factor: 2, minTimeoutInMs: 2_000, maxTimeoutInMs: 30_000, randomize: true },
  // Retries exhausted, aborted or crashed: never leave the article looking like HUI is still on it.
  onFailure: async ({ payload }: { payload: PublishArticlePayload }) => {
    if (!validPayload(payload)) return;
    await abandonPublish(db, payload.articleId, payload.action);
  },
  run: async (payload: PublishArticlePayload) => {
    if (!validPayload(payload)) throw new AbortTaskRunError("invalid payload");
    const [row] = await db.select({ siteId: articles.siteId }).from(articles).where(eq(articles.id, payload.articleId));
    if (!row) throw new AbortTaskRunError("article not found");
    try {
      const connector = await connectorForSite(db, row.siteId);
      const result =
        payload.action === "publish"
          ? await publishArticle(db, payload.articleId, connector)
          : payload.action === "unpublish"
            ? await unpublishArticle(db, payload.articleId, connector)
            : await retryPublishMeta(db, payload.articleId, connector);
      return { result };
    } catch (err) {
      if (err instanceof ConnectorError ? err.transient : isRetryableError(err)) throw err;
      // Error names only: never a message that could carry article text or a password.
      throw new AbortTaskRunError(err instanceof Error ? err.name : "publish failed");
    }
  },
});
