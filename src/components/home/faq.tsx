import { Plus } from "lucide-react";
import Link from "next/link";
import { Reveal } from "@/components/reveal";
import { Section, SectionHeading } from "@/components/ui/section-heading";
import { usd } from "@/lib/billing/format";
import { EXTRA_SITE_CENTS, PLANS } from "@/lib/billing/plans";

const { starter, pro, agency } = PLANS;
const sites = (n: number) => `${n} ${n === 1 ? "site" : "sites"}`;
const PRICE_ANSWER = `Paid plans are a flat price by site count: Starter ${usd(starter.monthlyCents)}/mo (${sites(starter.includedSites)}), Pro ${usd(pro.monthlyCents)}/mo (${sites(pro.includedSites)}) and Agency ${usd(agency.monthlyCents)}/mo (${agency.includedSites} sites, then ${usd(EXTRA_SITE_CENTS.month)}/site/mo). Annual is ${usd(starter.annualCents)}, ${usd(pro.annualCents)} or ${usd(agency.annualCents)} a year (2 months free).`;

const QUESTIONS: { q: string; a: React.ReactNode }[] = [
  {
    q: "Who decides what changes on my site?",
    a: "You do. HUI keeps a human in the loop: it shows you each change and confirms it with you before doing it, unless you switch on autopilot for that type of change. The free audit only reads your public pages and changes nothing.",
  },
  {
    q: "Do I need my own AI key?",
    a: "No. Paid plans start on HUI's free AI model, a free Google Gemini model, so fixes and articles work from day one. For best results, connect a key from the AI provider you prefer and pick the model you want: you pay that provider directly, and HUI never adds a markup.",
  },
  {
    q: "Won't AI-written articles hurt my rankings?",
    a: "Google ranks content that's helpful and shows real experience, however it was written. That's why HUI's article writer interviews you first and builds your answers, examples and opinions into each article. It's the human part that generic AI content is missing. Before you see a draft, HUI also checks it for phrases that sound like AI and rewrites them.",
  },
  {
    q: "Which websites does it work with?",
    a: "The audit works on any public website, for analysis only. Fixing and publishing start with WordPress, with more platforms to follow.",
  },
  {
    q: "What does it cost?",
    a: (
      <>
        The audit is free, with no card. {PRICE_ANSWER} Without your own AI key, HUI&apos;s free model costs you nothing. With your own key, you pay your AI provider directly for what HUI uses on it; HUI shows
        estimated usage per run. See the{" "}
        <Link href="/pricing" className="text-fog-200 underline decoration-accent-500/40 underline-offset-4 transition-colors hover:text-accent-400">
          pricing page
        </Link>
        .
      </>
    ),
  },
];

/** Objection handling, answered plainly. Native <details> keeps it accessible without JS. */
export function Faq() {
  return (
    <Section id="faq" aria-labelledby="faq-heading">
      <SectionHeading id="faq-heading" align="center" eyebrow="FAQ" title="Fair questions." muted="Plain answers." />
      <Reveal className="mx-auto mt-14 max-w-3xl">
        <div className="card-hairline glass divide-y divide-ink-700/60 overflow-hidden rounded-3xl">
          {QUESTIONS.map(({ q, a }) => (
            <details key={q} className="group px-6 py-5 transition-colors duration-300 open:bg-white/[0.02] sm:px-8">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 rounded text-base font-semibold text-fog-100 [&::-webkit-details-marker]:hidden">
                {q}
                <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-full border border-ink-600 text-fog-400 transition-all duration-300 group-open:rotate-45 group-open:border-accent-500/40 group-open:text-accent-400 group-hover:border-accent-500/40 motion-reduce:transition-none">
                  <Plus className="size-4" />
                </span>
              </summary>
              <p className="mt-3 max-w-prose pr-12 text-sm leading-relaxed text-fog-400">{a}</p>
            </details>
          ))}
        </div>
      </Reveal>
    </Section>
  );
}
