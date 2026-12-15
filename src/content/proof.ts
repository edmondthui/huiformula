/**
 * Customer proof shown on the homepage.
 *
 * ONLY real, permissioned proof goes here: a named customer who agreed in writing to be quoted,
 * with their own photo and their company's logo. Never invent quotes, people, logos, or numbers.
 * A site owned by HUI's founder may appear only with a `disclosure` saying so, and only with
 * figures read from its own Search Console and store reports.
 * Put image files in `public/proof/` and reference them as `/proof/<file>`.
 *
 * While these arrays are empty, the homepage hides the testimonial slots and the customer-story
 * section and pairs each benefit with a verifiable product fact instead.
 */

/** Homepage benefits a testimonial can be paired with (see `src/components/home/benefits.tsx`). */
export type BenefitId = "clarity" | "control" | "content" | "cost";

export type Testimonial = {
  quote: string;
  name: string;
  role: string;
  company: string;
  /** Customer headshot, e.g. "/proof/jane-doe.jpg" (square, at least 96x96). */
  photoSrc: string;
  /** Company logo, e.g. "/proof/acme-logo.svg". */
  logoSrc: string;
  /** Which benefit this quote backs up; it renders beside that benefit. */
  benefitId: BenefitId;
  /** A measured, customer-verified result, e.g. { value: "+38%", label: "organic clicks in 90 days" }. */
  metric?: { value: string; label: string };
};

export type CaseStudy = {
  customer: string;
  /** Kind of site, shown as a badge on the card, e.g. "Shopify store". */
  category: string;
  logoSrc: string;
  photoSrc: string;
  problem: string;
  whatHuiDid: string;
  result: string;
  metric: { value: string; label: string };
  /** Full write-up, if published. */
  link?: string;
  /** One-line result for proof lines elsewhere (hero, pricing), completing "<customer> …". */
  headline?: string;
  /** Short form of `disclosure` for those one-line placements. */
  shortDisclosure?: string;
  /** Required when the business is connected to HUI, e.g. owned by its founder. Shown with the story. */
  disclosure?: string;
};

export const testimonials: Testimonial[] = [];

/** Heading for the case-study section and index: these are the founder's sites, not customers'. */
export const caseStudiesTitle = "Results on our founder's own sites";

/** Shown with every case-study listing, at full contrast. */
export const caseStudiesDisclaimer =
  "These are two sites owned by our founder, run with hands-on attention. Results vary by site, competition and season. We don't guarantee any ranking or traffic result.";

/** Label for `whatHuiDid`, and the note that goes with it. */
export const whatWeDidLabel = "What we did";
export const whatWeDidNote = "Using the workflow HUI now automates.";

/**
 * Snack Plushies figures: Google Search Console (sc-domain:snackplushies.com) and Shopify reports,
 * pulled 2026-12-12. Windows: the 28 days to 2026-10-14 vs the 28 days to 2026-12-09 (Search
 * Console), and 2026-08-20..10-15 vs 2026-10-16..12-11 (Shopify). The work started 2026-10-16.
 */
export const caseStudies: CaseStudy[] = [
  {
    customer: "Snack Plushies",
    category: "Shopify store",
    logoSrc: "/proof/snack-plushies-logo.png",
    photoSrc: "/proof/snack-plushies-fish.jpg",
    problem:
      "A small Shopify store selling snack-shaped plushies. Google showed it about 3,800 times a month, and almost every click Google could tie to a search was someone typing the brand name.",
    whatHuiDid:
      "Fixed the audit findings (structured data, meta descriptions, a misused heading, an llms.txt file), published 51 articles in eight weeks, and reworked internal links so each search phrase points at the one page that should rank for it.",
    result:
      "In the 28 days to December 9, Google sent 668 clicks, up from 59 in the 28 days before the work began. The site averaged a first-page position for 218 searches, up from 40. Orders from search went from 1 to 11 over eight weeks.",
    metric: { value: "11×", label: "clicks from Google search, 28 days vs. the 28 days before" },
    link: "/case-studies/snack-plushies",
    headline: "went from 59 to 668 clicks from Google in eight weeks.",
    shortDisclosure: "Our founder's own store.",
    disclosure: "Snack Plushies is owned by HUI's founder. It is where the workflow HUI runs was built and tested.",
  },
  /**
   * MyStateLLC figures: Google Search Console (https://www.mystatellc.com/), pulled 2026-12-14.
   * Windows: Oct 7 – Nov 3, 2026 (the 28 days before the Nov 4 index prune) vs Nov 13 – Dec 10, 2026.
   * The site launched 2026-05-26; the daily loop was added 2026-09-12.
   */
  {
    customer: "MyStateLLC",
    category: "Content site",
    logoSrc: "/proof/mystatellc-logo.png",
    photoSrc: "/proof/mystatellc-cover.png",
    problem:
      "A five-month-old guide site for starting an LLC, with thousands of state-by-state pages. Clicks from Google had sat near 190 a week for three months, and most pages earned none.",
    whatHuiDid:
      "Took 1,599 thin pages out of Google's index, rebuilt internal links so hub pages feed the pages that should rank, and fixed what the audit found: snippets, structured data and mobile layout.",
    result:
      "In the 28 days to December 10, Google sent 1,217 clicks, up from 721 in the 28 days before the cleanup. Searches with a first-page average position went from 1,970 to 5,245.",
    metric: { value: "+69%", label: "clicks from Google search, 28 days vs. the 28 days before" },
    link: "/case-studies/mystatellc",
    headline: "went from 721 to 1,217 clicks from Google a month after removing 1,599 thin pages.",
    shortDisclosure: "Our founder's own site.",
    disclosure: "MyStateLLC is owned by HUI's founder. It runs the same daily loop HUI runs for customers.",
  },
];
