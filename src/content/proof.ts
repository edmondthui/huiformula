/**
 * Customer proof shown on the homepage.
 *
 * ONLY real, permissioned proof goes here: a named customer who agreed in writing to be quoted,
 * with their own photo and their company's logo. Never invent quotes, people, logos, or numbers.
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
  logoSrc: string;
  photoSrc: string;
  problem: string;
  whatHuiDid: string;
  result: string;
  metric: { value: string; label: string };
  /** Full write-up, if published. */
  link?: string;
};

export const testimonials: Testimonial[] = [];

export const caseStudies: CaseStudy[] = [];
