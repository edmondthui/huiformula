/** Topics copy, importable anywhere (no server or Trigger.dev imports here). */
import type { TopicsOutcome } from "./suggest";

/** Fixed, owner-facing copy for a topics run that ended without suggestions (never provider text). */
export const TOPICS_FAILED_COPY: Record<Exclude<TopicsOutcome, "ran">, string> = {
  no_key: "Add your AI key in Settings to get topic suggestions.",
  over_cap: "Your monthly AI token cap is reached. Topics will be suggested again next month or when you raise the cap.",
  budget_hit: "Topic suggestions stopped at their token budget. Try again.",
  failed: "Topic suggestions didn't finish. Try again.",
};
