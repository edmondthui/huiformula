/** Fixed copy for each platform HUI can write to, so queue and publish code never hard-codes a platform name. */
import { PUBLISH_COPY } from "@/lib/articles/copy";
import { AUTH_MESSAGE } from "./wp-client";

export type WritePlatform = "wordpress" | "shopify";

/** The write platform of a connector's platform; a manual connector gets WordPress's copy (it never writes, the copy is for "not connected"). */
export const writePlatformOf = (c: { platform: "wordpress" | "shopify" | "manual" }): WritePlatform =>
  c.platform === "shopify" ? "shopify" : "wordpress";

export const PLATFORM_NAME: Record<WritePlatform, string> = { wordpress: "WordPress", shopify: "Shopify" };

/** Stored on a Shopify connection and shown when Shopify stops accepting HUI's tokens. */
export const SHOPIFY_RECONNECT_MESSAGE =
  "Shopify stopped accepting HUI's access. Open HUI from Apps in your Shopify admin to reconnect.";

/** An item for a store without an active HUI plan in Shopify (re-exported by `shopify-billing`). */
export const SHOPIFY_PLAN_NEEDED_MESSAGE = "This store has no HUI plan yet. Choose a plan in Shopify, then Refresh this item.";

export function authFailedItemMessage(p: WritePlatform): string {
  return p === "shopify"
    ? "Shopify stopped accepting HUI's access. Open HUI from Apps in your Shopify admin to reconnect, then Refresh this item."
    : "WordPress stopped accepting HUI's password. Connect WordPress again in Settings, then Refresh this item.";
}

export function notConnectedItemMessage(p: WritePlatform): string {
  return p === "shopify"
    ? "Shopify isn't connected any more. Open HUI from Apps in your Shopify admin to reconnect, then Refresh this item."
    : "WordPress isn't connected any more. Connect it in Settings, then Refresh this item.";
}

export function differentMessage(p: WritePlatform): string {
  return `${PLATFORM_NAME[p]} saved something different from what HUI sent.`;
}

export function undoDifferentMessage(p: WritePlatform): string {
  return `${PLATFORM_NAME[p]} saved something different from the old value, so this wasn't undone.`;
}

export function genericItemMessage(p: WritePlatform): string {
  return `HUI couldn't make this change on ${PLATFORM_NAME[p]}.`;
}

/** What a stored connection error says when the platform rejects HUI's credentials. */
export function connectionAuthMessage(p: WritePlatform): string {
  return p === "shopify" ? SHOPIFY_RECONNECT_MESSAGE : AUTH_MESSAGE;
}

/** The text of the connection error when it has no message of its own. */
export function connectionStoppedMessage(p: WritePlatform): string {
  return `The ${PLATFORM_NAME[p]} connection stopped working.`;
}

export type PublishCopy = { [K in keyof typeof PUBLISH_COPY]: string } & {
  /** Note on an article published hidden (not visible yet); null where the platform has no such note. */
  hidden: string | null;
  /** Note after Unpublish when the post is hidden, not removed; null where it goes to a trash instead. */
  unpublished: string | null;
  /** An article that can't be published because the store has no HUI plan yet; null where billing isn't the platform's. */
  planNeeded: string | null;
};

const WORDPRESS_PUBLISH_COPY: PublishCopy = { ...PUBLISH_COPY, hidden: null, unpublished: null, planNeeded: null };

const SHOPIFY_PUBLISH_COPY: PublishCopy = {
  gone: "This blog post was already removed in Shopify.",
  notConnected: "HUI isn't connected to Shopify for this site. Open HUI from Apps in your Shopify admin to reconnect, then try again.",
  incomplete: PUBLISH_COPY.incomplete,
  failed: "HUI couldn't publish this article to Shopify. Approve it again to retry.",
  stuck: "Publishing didn't finish. Check your Shopify blog for this post before you approve it again.",
  unpublishFailed: "HUI couldn't hide this blog post in Shopify. Try again.",
  hidden: "Saved as a hidden blog post. Find it in Shopify under Content → Blog posts.",
  unpublished: "Hidden in Shopify. The hidden copy stays under Content → Blog posts; delete it there if you don't want it.",
  planNeeded: "This store has no HUI plan yet. Choose a plan in Shopify, then try again.",
};

export function publishCopy(p: WritePlatform): PublishCopy {
  return p === "shopify" ? SHOPIFY_PUBLISH_COPY : WORDPRESS_PUBLISH_COPY;
}
