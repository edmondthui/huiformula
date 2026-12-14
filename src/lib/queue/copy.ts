/** Review queue copy, shared by the server view and the client components (no server imports here). */
import type { ChangeStatus, ChangeType } from "./types";

export const STATUS_LABEL: Record<ChangeStatus, string> = {
  pending: "Waiting for you",
  approved: "Approved",
  rejected: "Rejected",
  applied: "Live",
  failed: "Failed",
  stale: "Changed on your site",
  rolled_back: "Undone",
};

/** What the owner does by hand for a manual item, per type. */
export const MANUAL_STEP: Record<ChangeType, string> = {
  seo_title: "Set this as the page's SEO title in your SEO plugin or site builder.",
  meta_description: "Set this as the page's meta description in your SEO plugin or site builder.",
  image_alt: "Set this as the image's alt text.",
  broken_link_fix: "Remove this broken link from the page and keep its text.",
  canonical: "Set this as the page's canonical URL.",
  content_edit: "Replace this section of the page with the new text.",
  faq_section: "Add this FAQ section to the page as HTML (a code or Custom HTML block). Keep the two hui:faq comment lines around it: HUI finds the section by them on the next daily check.",
  summary_block: "Add this summary near the top of the page as HTML (a code or Custom HTML block). Keep the two hui:summary comment lines around it: HUI finds the summary by them on the next daily check.",
  internal_link: "Link this phrase on the page to the address shown.",
  excerpt: "Set this as the post's excerpt.",
  post_terms: "Set these categories and tags on the post.",
  slug_change: "Change the page's address to this, and redirect the old address to it.",
  redirect: "Add a redirect from the old address to this one.",
  noindex: "Remove noindex from this page so search engines can show it.",
  schema_jsonld: 'Add this script tag to the page as it is. Keep data-hui="1" on it: HUI finds the structured data by it on the next daily check.',
  robots_txt: "Replace your robots.txt with this.",
  llms_txt: "Save this as llms.txt at the root of your site.",
  site_tagline: "Set this as your site's tagline.",
  seo_template: "Set this as the title template in your SEO plugin.",
};

export const CHECKED_NEXT_DAILY = "HUI checks your live page on the next daily check.";
export const STALE_COPY = "This changed on your site after HUI proposed it, so HUI didn't touch it.";
export const SLUG_NOTE = "Adds a redirect from the old address.";
export const INDEX_NOTE = "Lets Google show this page.";

export const MARKED_DONE_BY_YOU = "Marked as done by you.";
/** Status badge of a manual item the owner marked done that HUI can't check on the page. */
export const MARKED_DONE_LABEL = "Marked as done";
export const CANT_CHECK = "HUI can't check this on your live page.";
export const NO_AI_WORK = "No AI work needed. HUI proposes only the fixes that need no AI.";

/** A proposal run that failed or was found stuck. */
export const PROPOSAL_FAILED_MESSAGE = "HUI couldn't finish proposing changes for this site.";
