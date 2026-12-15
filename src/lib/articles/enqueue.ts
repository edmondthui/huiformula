import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import type { buildVoiceTask } from "@/trigger/build-voice";
import type { publishArticleTask } from "@/trigger/publish-article";
import type { writeArticleTask } from "@/trigger/write-article";

/**
 * Hands a site to the `build-voice` task (`rebuild`: replace the voice the owner never edited). The
 * global key lives one hour: a double submit runs once, so a rebuild passes a key of its own.
 */
export async function enqueueBuildVoice(siteId: string, key: string, opts: { rebuild?: boolean } = {}): Promise<void> {
  const idempotencyKey = await idempotencyKeys.create(key, { scope: "global" });
  await tasks.trigger<typeof buildVoiceTask>("build-voice", opts.rebuild ? { siteId, rebuild: true } : { siteId }, { idempotencyKey, idempotencyKeyTTL: "1h" });
}

/**
 * Hands an article to the `write-article` task (`rewrite`: the interview was already learned from).
 * The global key lives one hour: a double submit runs once.
 */
export async function enqueueWriteArticle(articleId: string, key: string, opts: { rewrite?: boolean } = {}): Promise<void> {
  const idempotencyKey = await idempotencyKeys.create(key, { scope: "global" });
  const payload = opts.rewrite ? { articleId, rewrite: true } : { articleId };
  await tasks.trigger<typeof writeArticleTask>("write-article", payload, { idempotencyKey, idempotencyKeyTTL: "1h" });
}

/**
 * Hands an article to the `publish-article` task (publish, unpublish or retry the meta
 * description), one at a time per site. The caller's key names the article's state (its
 * `updatedAt`), so a double submit runs once while a later action gets a run of its own; it lives one hour.
 */
export async function enqueuePublishArticle(
  siteId: string,
  articleId: string,
  action: "publish" | "unpublish" | "retry_meta",
  key: string,
): Promise<void> {
  const idempotencyKey = await idempotencyKeys.create(key, { scope: "global" });
  await tasks.trigger<typeof publishArticleTask>("publish-article", { articleId, action }, { idempotencyKey, idempotencyKeyTTL: "1h", concurrencyKey: siteId });
}
