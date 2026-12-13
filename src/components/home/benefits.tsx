import { Eye, KeyRound, PenLine, ShieldCheck, type LucideIcon } from "lucide-react";
import { type BenefitId, type Testimonial, testimonials as allTestimonials } from "@/content/proof";
import { TestimonialCard } from "./testimonial-card";

type Benefit = {
  id: BenefitId;
  title: string;
  body: string;
  /** Verifiable product fact shown when no real testimonial backs this benefit yet. */
  fact: { icon: LucideIcon; headline: string; detail: string };
};

const BENEFITS: Benefit[] = [
  {
    id: "clarity",
    title: "See what's holding your site back",
    body: "A plain-language report: what's broken, why it matters, and the order to fix it in.",
    fact: {
      icon: Eye,
      headline: "If HUI can't measure something, it says so instead of guessing.",
      detail: "That's the “Not measured” line in the example report above.",
    },
  },
  {
    id: "control",
    title: "Fixes happen with your say-so",
    body: "HUI shows you each change before it goes live. When you trust it, switch on autopilot and let it run.",
    fact: {
      icon: ShieldCheck,
      headline: "You approve every change.",
      detail: "Autopilot stays off until you turn it on.",
    },
  },
  {
    id: "content",
    title: "New articles, written and published",
    body: "HUI writes about the questions your customers type into Google and publishes the articles to your site.",
    fact: {
      icon: PenLine,
      headline: "Publishes to WordPress first.",
      detail: "Articles wait for your approval too, unless autopilot is on.",
    },
  },
  {
    id: "cost",
    title: "No markup on AI",
    body: "You connect your own AI key from any provider. HUI charges a flat price per site, so AI costs are exactly what your provider bills you.",
    fact: {
      icon: KeyRound,
      headline: "Your key, your provider's price.",
      detail: "HUI adds nothing on top of your AI bill.",
    },
  },
];

function ProductFact({ fact }: { fact: Benefit["fact"] }) {
  const Icon = fact.icon;
  return (
    <div className="flex h-full gap-4 rounded-2xl border border-dashed bg-background p-6">
      <Icon aria-hidden className="mt-0.5 size-5 shrink-0 text-muted-foreground" strokeWidth={1.75} />
      <div>
        <p className="font-medium text-pretty">{fact.headline}</p>
        <p className="mt-1 text-sm text-muted-foreground">{fact.detail}</p>
      </div>
    </div>
  );
}

/**
 * Each benefit sits beside its proof: a real testimonial for that benefit when one exists in
 * `src/content/proof.ts`, otherwise an honest product fact.
 */
export function Benefits({ testimonials = allTestimonials }: { testimonials?: Testimonial[] }) {
  return (
    <section aria-labelledby="benefits-heading" className="mx-auto w-full max-w-5xl px-5 py-16 sm:py-24">
      <h2 id="benefits-heading" className="max-w-2xl font-heading text-3xl font-semibold tracking-tight sm:text-4xl">
        What you get
      </h2>
      <ul className="mt-12 divide-y border-y">
        {BENEFITS.map((b) => {
          const proof = testimonials.find((t) => t.benefitId === b.id);
          return (
            <li key={b.id} className="grid gap-6 py-10 md:grid-cols-[1fr_1.1fr] md:gap-12">
              <div>
                <h3 className="font-heading text-xl font-semibold sm:text-2xl">{b.title}</h3>
                <p className="mt-2 max-w-md text-muted-foreground">{b.body}</p>
              </div>
              {proof ? <TestimonialCard t={proof} /> : <ProductFact fact={b.fact} />}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
