import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import type { buildVoiceTask } from "@/trigger/build-voice";

/** Hands a site to the `build-voice` task. The global key lives one hour: a double submit runs once. */
export async function enqueueBuildVoice(siteId: string, key: string): Promise<void> {
  const idempotencyKey = await idempotencyKeys.create(key, { scope: "global" });
  await tasks.trigger<typeof buildVoiceTask>("build-voice", { siteId }, { idempotencyKey, idempotencyKeyTTL: "1h" });
}
