/** Topics copy, importable anywhere (no server or Trigger.dev imports here). */
import type { TopicsOutcome } from "./suggest";

/** Fixed, owner-facing copy for a topics run that ended without suggestions (never provider text). */
export const TOPICS_FAILED_COPY: Record<Exclude<TopicsOutcome, "ran">, string> = {
  no_key: "Add your AI key in Settings to get topic suggestions.",
  over_cap: "Your monthly AI token cap is reached. Topics will be suggested again next month or when you raise the cap.",
  budget_hit: "Topic suggestions stopped at their token budget. Try again.",
  failed: "Topic suggestions didn't finish. Try again.",
};

/** A rejected improve topic cannot come back while another live suggestion improves its page. */
export const PAGE_TAKEN_COPY = "Another suggestion already improves this page.";
/** The owner typed a query an improve topic already covers: that topic was accepted, kind kept. */
export const PROMOTED_IMPROVE_COPY = "A page on your site already covers this search. HUI saved it as an improvement to that page.";

/**
 * The month's article limit is reached. For a plan through Shopify the page adds a link to HUI's
 * plan picker after this copy; any other plan is upgraded on the Billing page.
 */
export function articleCapCopy(throughShopify: boolean): string {
  const base = "You've reached this month's article limit for this site. It resets at the start of next month";
  return throughShopify ? `${base}.` : `${base}, or upgrade your plan in Billing.`;
}
