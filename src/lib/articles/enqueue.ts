import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import type { buildVoiceTask } from "@/trigger/build-voice";
import type { writeArticleTask } from "@/trigger/write-article";

/** Hands a site to the `build-voice` task. The global key lives one hour: a double submit runs once. */
export async function enqueueBuildVoice(siteId: string, key: string): Promise<void> {
  const idempotencyKey = await idempotencyKeys.create(key, { scope: "global" });
  await tasks.trigger<typeof buildVoiceTask>("build-voice", { siteId }, { idempotencyKey, idempotencyKeyTTL: "1h" });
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
