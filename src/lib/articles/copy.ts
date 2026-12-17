/** Article writer copy, importable anywhere (no server or Trigger.dev imports here). Fixed text only, never provider text. */
import type { WritePlatform } from "@/lib/connectors/platform-copy";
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

/** Publishing copy for each write platform (WordPress's is `PUBLISH_COPY`). */
export type PublishCopy = { [K in keyof typeof PUBLISH_COPY]: string } & {
  /** Note on an article published hidden (not visible yet); null where the platform has no such note. */
  hidden: string | null;
  /** Note after Unpublish when the post is hidden, not removed; null where it goes to a trash instead. */
  unpublished: string | null;
  /** An article that can't be published because the store has no HUI plan yet; null where billing isn't the platform's. */
  planNeeded: string | null;
  /** An article that can't be published because the account's plan is billed by card and must move to Shopify first; null where billing isn't the platform's. */
  movePlan: string | null;
};

const WORDPRESS_PUBLISH_COPY: PublishCopy = { ...PUBLISH_COPY, hidden: null, unpublished: null, planNeeded: null, movePlan: null };

const SHOPIFY_PUBLISH_COPY: PublishCopy = {
  gone: "This blog post was already removed in Shopify.",
  notConnected: "HUI isn't connected to Shopify for this site. Open HUI from Apps in your Shopify admin to reconnect, then try again.",
  incomplete: PUBLISH_COPY.incomplete,
  failed: "HUI couldn't publish this article to Shopify. Approve it again to retry.",
  stuck: "Publishing didn't finish. Check your Shopify blog for this post before you approve it again.",
  unpublishFailed: "HUI couldn't hide this blog post in Shopify. Try again.",
  // Said as what HUI did, so it stays true after the owner makes the post visible in Shopify.
  hidden: "HUI saved this as a hidden blog post. Shopify lists it under Content → Blog posts, where you can make it visible.",
  unpublished: "Hidden in Shopify. The hidden copy stays under Content → Blog posts; delete it there if you don't want it.",
  planNeeded: "This store has no HUI plan yet. Choose a plan in Settings, then try again.",
  movePlan: "Your plan is billed by card. Move it to Shopify in Settings to publish this, then try again.",
};

export function publishCopy(p: WritePlatform): PublishCopy {
  return p === "shopify" ? SHOPIFY_PUBLISH_COPY : WORDPRESS_PUBLISH_COPY;
}

/** Unpublish found the post's status changed in WordPress (moved to draft, made private, …); it was still trashed. */
export function changedPostNote(status: string): string {
  const shown = /^[a-z][a-z_-]{0,19}$/.test(status) ? status : "changed";
  return `This post had been changed in WordPress (it was ${shown}). HUI moved it to the trash.`;
}

/** Writing an article for an improve topic: HUI cannot rewrite existing pages yet. */
export const IMPROVE_NOT_YET_COPY = "HUI can't rewrite existing pages yet. This topic is saved for when it can.";

/** The article page's words for where an article is published, by the site's platform (a site HUI can't publish to reads as WordPress). */
export interface ArticlePageCopy {
  /** The Edit form's picker: its label and its empty choice. */
  pickerLabel: string;
  pickerDefault: string;
  /** Beside Unpublish. */
  unpublishHelp: string;
  /** While the article is `publishing`. */
  publishing: string;
  /** Flashes after an action (`?q=`). */
  flashPublishing: string;
  flashNotConnected: string;
  flashUnpublishing: string;
  flashNotUnpublishable: string;
}

const WORDPRESS_ARTICLE_PAGE_COPY: ArticlePageCopy = {
  pickerLabel: "Category",
  pickerDefault: "WordPress's default category",
  unpublishHelp: "Moves the post to WordPress's trash, where you can restore it.",
  publishing: "Publishing to WordPress…",
  flashPublishing: "HUI is publishing your article to WordPress.",
  flashNotConnected: "HUI isn't connected to WordPress for this site. Connect it in Settings, then approve the article.",
  flashUnpublishing: "HUI is moving the post to WordPress's trash. Refresh in a moment to see it done.",
  flashNotUnpublishable: "This article isn't published on WordPress.",
};

const SHOPIFY_ARTICLE_PAGE_COPY: ArticlePageCopy = {
  pickerLabel: "Blog",
  pickerDefault: "Your store's first blog",
  unpublishHelp: "Hides the post in Shopify. HUI never deletes it; you can delete it there.",
  publishing: "Publishing to Shopify…",
  flashPublishing: "HUI is publishing your article to your Shopify blog.",
  flashNotConnected: "HUI isn't connected to Shopify for this site. Open HUI from Apps in your Shopify admin to reconnect, then approve the article.",
  flashUnpublishing: "HUI is hiding the post in Shopify. Refresh in a moment to see it done.",
  flashNotUnpublishable: "This article isn't published on Shopify.",
};

export function articlePageCopy(platform: "wordpress" | "shopify" | "manual"): ArticlePageCopy {
  return platform === "shopify" ? SHOPIFY_ARTICLE_PAGE_COPY : WORDPRESS_ARTICLE_PAGE_COPY;
}
