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

/** The chat route's refusal codes, as the chat shows them. Unknown codes show INTERVIEW_FAILED_COPY. */
export const INTERVIEW_REFUSAL_COPY: Record<string, string> = {
  paused: "This site is paused, so HUI can't continue the interview.",
  too_long: "Keep each answer under 4,000 characters.",
  invalid: "Type an answer first.",
  turn_limit: "That's as many answers as one interview takes. Write the article now.",
  busy: "HUI is still replying. Give it a moment.",
  rate_limited: "You're sending answers very quickly. Wait a few minutes, then try again.",
  interview_budget: "This interview has used its AI budget. Write the article now.",
  over_cap: "Your monthly AI token cap is reached. Raise it in Settings or try again next month.",
  no_key: "Add your AI key in Settings so HUI can interview you.",
  unpaid: "Interviews need a paid plan.",
  unauthenticated: "Your session ended. Sign in again to continue.",
};

/** A request that never reached HUI (offline, connection dropped before an answer). */
export const INTERVIEW_NOT_SENT_COPY = "That didn't send. Check your connection and try again.";

/** Shown while the site's voice is learned, before the opening question. */
export const VOICE_WAIT_COPY = "Reading your site to learn your voice…";

/** Asked before an interview is discarded (article page and topic row). */
export const DISCARD_CONFIRM = "Discard this interview? Your answers here are deleted.";

/** Stored as the interviewer's reply when it only called `ready_to_write`, without text. */
export const READY_REPLY_COPY = "I have what I need. Write the article?";

/** Publishing and unpublishing outcomes the article page shows (fixed copy; WordPress's own refusals are shown scrubbed). */
export const PUBLISH_COPY = {
  /** Unpublish found the post already deleted (or in the trash) in WordPress. */
  gone: "This post was already removed in WordPress.",
  notConnected: "HUI isn't connected to WordPress for this site. Connect it again in Settings, then try again.",
  incomplete: "This article is missing its title, meta description, slug or body. Edit it, then approve it again.",
  /** Publishing gave up (WordPress kept failing, or the task crashed). */
  failed: "HUI couldn't publish this article to WordPress. Approve it again to retry.",
  /** No word back from publishing for 30 minutes: a post may exist, so the owner checks first. */
  stuck: "Publishing didn't finish. Check WordPress for this post before you approve it again.",
  unpublishFailed: "HUI couldn't move this post to WordPress's trash. Try again.",
} as const;

/** Unpublish found the post's status changed in WordPress (moved to draft, made private, …); it was still trashed. */
export function changedPostNote(status: string): string {
  const shown = /^[a-z][a-z_-]{0,19}$/.test(status) ? status : "changed";
  return `This post had been changed in WordPress (it was ${shown}). HUI moved it to the trash.`;
}

/** Writing an article for an improve topic: HUI cannot rewrite existing pages yet. */
export const IMPROVE_NOT_YET_COPY = "HUI can't rewrite existing pages yet. This topic is saved for when it can.";
