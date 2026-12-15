/** Article writer copy, importable anywhere (no server or Trigger.dev imports here). Fixed text only, never provider text. */
import { ARTICLE_FAILED_COPY } from "./types";
import type { VoiceOutcome } from "./voice";

/** A voice run that did not build a voice. */
export const VOICE_FAILED_COPY: Record<Exclude<VoiceOutcome, "built" | "too_little_text">, string> = {
  no_key: "Add your AI key in Settings so HUI can learn your voice.",
  over_cap: "Your monthly AI token cap is reached. HUI will learn your voice when you raise the cap or next month.",
  budget_hit: "Learning your voice stopped at its token budget. Try again.",
  failed: "HUI couldn't learn your voice from your site. Try again.",
};

/** A writing run that did not produce an article, by outcome (stored on the article and its run). */
export const ARTICLE_RUN_COPY = {
  failed: ARTICLE_FAILED_COPY,
  budget_hit: "HUI stopped this article at its token budget. Nothing was published. Try again.",
  no_key: "Add your AI key in Settings so HUI can write this article. Nothing was published.",
  over_cap: "Your monthly AI token cap is reached. Raise it in Settings or try again next month. Nothing was published.",
  cap_full: "You've reached this month's article limit for this site. Nothing was charged.",
} as const;

/** An interview reply that failed, or never finished (the stream died without reporting back). */
export const INTERVIEW_FAILED_COPY = "HUI couldn't reply. Your message was saved. Try again.";
