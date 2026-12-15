import { Eye, KeyRound, PenLine, ShieldCheck, type LucideIcon } from "lucide-react";
import { Reveal } from "@/components/reveal";
import { Section, SectionHeading } from "@/components/ui/section-heading";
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
      detail: "Every report lists what couldn't be measured, and why.",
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
    title: "Articles with your experience in them",
    body: "HUI's article writer interviews you before it writes. Your answers, stories and opinions go into the article, so it has the first-hand experience Google looks for and generic AI writing can't fake. That is designed to help your articles, and your whole site, rank. Then every draft gets an editing pass to remove the tells of AI writing, so it reads like you wrote it.",
    fact: {
      icon: PenLine,
      headline: "Every article starts with a short interview.",
      detail: "Publishes to WordPress first, and waits for your approval unless autopilot is on.",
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
  return (
    <div className="rounded-2xl border border-dashed border-ink-600 bg-ink-900/60 p-4">
      <p className="text-sm font-medium text-fog-100">{fact.headline}</p>
      <p className="mt-1 text-[13px] text-fog-500">{fact.detail}</p>
    </div>
  );
}

/**
 * "Why" grid (design.md §4.3): 1px gaps on an ink field draw the rules between cells. Each benefit
 * sits beside its proof: a real testimonial for that benefit when one exists in
 * `src/content/proof.ts`, otherwise an honest product fact.
 */
export function Benefits({ testimonials = allTestimonials }: { testimonials?: Testimonial[] }) {
  return (
    <Section id="benefits" aria-labelledby="benefits-heading">
      <SectionHeading
        id="benefits-heading"
        eyebrow="What you get"
        title="SEO that keeps happening."
        muted="Without you having to remember it."
        intro="Four things HUI does for your site, each with the proof behind it."
      />
      <ul className="mt-14 grid gap-px overflow-hidden rounded-3xl border border-ink-700/60 bg-ink-700/40 sm:grid-cols-2">
        {BENEFITS.map((b, i) => {
          const proof = testimonials.find((t) => t.benefitId === b.id);
          const Icon = b.fact.icon;
          return (
            <Reveal as="li" key={b.id} className="h-full" delay={i * 60}>
              <div className="group relative flex h-full flex-col bg-ink-950/80 p-8 transition-colors duration-500 hover:bg-ink-900/80">
                <span aria-hidden className="absolute inset-x-0 top-0 h-px scale-x-0 bg-gradient-to-r from-transparent via-accent-500/60 to-transparent transition-transform duration-500 group-hover:scale-x-100" />
                <span aria-hidden className="flex size-10 items-center justify-center rounded-xl border border-ink-600 text-fog-300 transition-colors duration-300 group-hover:border-accent-500/30 group-hover:text-accent-400">
                  <Icon className="size-[18px]" strokeWidth={1.75} />
                </span>
                <h3 className="mt-5 text-base font-semibold text-fog-100">{b.title}</h3>
                <p className="mt-2.5 text-sm leading-relaxed text-fog-400">{b.body}</p>
                <div className="mt-6 flex-1 content-end">
                  {proof ? <TestimonialCard t={proof} /> : <ProductFact fact={b.fact} />}
                </div>
              </div>
            </Reveal>
          );
        })}
      </ul>
    </Section>
  );
}
