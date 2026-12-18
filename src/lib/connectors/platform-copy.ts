/** Fixed copy for each platform HUI can write to, so queue and publish code never hard-codes a platform name. */
import { AUTH_MESSAGE } from "./wp-client";

export type WritePlatform = "wordpress" | "shopify";

/** The write platform of a connector's platform; a manual connector gets WordPress's copy (it never writes, the copy is for "not connected"). */
export const writePlatformOf = (c: { platform: "wordpress" | "shopify" | "manual" }): WritePlatform =>
  c.platform === "shopify" ? "shopify" : "wordpress";

export const PLATFORM_NAME: Record<WritePlatform, string> = { wordpress: "WordPress", shopify: "Shopify" };

/** Stored on a Shopify connection and shown when Shopify stops accepting HUI's tokens. */
export const SHOPIFY_RECONNECT_MESSAGE =
  "Shopify stopped accepting HUI's access. Open HUI from Apps in your Shopify admin to reconnect.";

/** An item for a store whose account has no HUI plan billed through Shopify (re-exported by `shopify-billing`). */
export const SHOPIFY_PLAN_NEEDED_MESSAGE = "This store has no HUI plan yet. Choose a plan in Settings, then Refresh this item.";
/** What `SHOPIFY_PLAN_NEEDED_MESSAGE` said before HUI had its own plan picker: items that failed then still carry it. */
const SHOPIFY_PLAN_NEEDED_MESSAGE_OLD = "This store has no HUI plan yet. Choose a plan in Shopify, then Refresh this item.";
/** An item for a store whose account's plan is billed by card (Stripe): it must move to Shopify first (spec D2). */
export const SHOPIFY_MOVE_PLAN_MESSAGE = "Your plan is billed by card. Move it to Shopify in Settings to apply this, then Refresh this item.";

/** Whether a failed item's stored message asks for a plan: to choose one, or to move the card plan to Shopify. */
export function isPlanFailure(message: string | null): boolean {
  return message === SHOPIFY_PLAN_NEEDED_MESSAGE || message === SHOPIFY_PLAN_NEEDED_MESSAGE_OLD || message === SHOPIFY_MOVE_PLAN_MESSAGE;
}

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
