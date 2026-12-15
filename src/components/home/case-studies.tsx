import { ArrowRight, CircleCheck } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { Reveal } from "@/components/reveal";
import { Section, SectionHeading } from "@/components/ui/section-heading";
import { type CaseStudy, caseStudies as allCaseStudies, caseStudiesDisclaimer, caseStudiesTitle, whatWeDidLabel, whatWeDidNote } from "@/content/proof";

/**
 * Customer stories, as showcase cards (design.md §4.2). Renders nothing when there are none; a
 * founder-owned site carries its disclosure.
 */
export function CaseStudies({ items = allCaseStudies }: { items?: CaseStudy[] }) {
  if (items.length === 0) return null;
  return (
    <Section aria-labelledby="stories-heading" className="border-y border-ink-700/50">
      <SectionHeading
        id="stories-heading"
        eyebrow="Case studies"
        title={caseStudiesTitle}
        intro="Real numbers from Search Console and store reports, with nothing rounded up."
      />
      <p className="mt-4 max-w-2xl text-sm leading-relaxed text-fog-200">{caseStudiesDisclaimer}</p>
      <div className="mt-14 grid gap-5">
        {items.map((c) => (
          <Reveal key={c.customer}>
            <article className="card-hairline glass group relative grid overflow-hidden rounded-3xl md:grid-cols-[1fr_1.15fr]">
              {/* The whole image shows at its own aspect ratio: no crop, no overlay on top of it. */}
              <div className="flex flex-col gap-4 bg-ink-900/60 p-4 sm:p-6 md:justify-center">
                <div className="flex items-center justify-between">
                  <span className="glass-strong rounded-full px-3 py-1 text-[11px] font-medium text-fog-200">{c.category}</span>
                  <span className="rounded-full bg-fog-100 px-3 py-1.5">
                    <Image src={c.logoSrc} alt={`${c.customer} logo`} width={120} height={40} className="h-5 w-auto max-w-24 object-contain" />
                  </span>
                </div>
                <div className="overflow-hidden rounded-2xl border border-ink-700/60">
                  <Image
                    src={c.photoSrc}
                    alt={c.customer}
                    width={1200}
                    height={900}
                    sizes="(min-width: 768px) 45vw, 100vw"
                    className="h-auto w-full transition-transform duration-700 group-hover:scale-[1.02]"
                  />
                </div>
              </div>
              <div className="flex flex-1 flex-col gap-5 p-6 sm:p-8">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <h3 className="text-2xl font-semibold text-fog-100">{c.customer}</h3>
                    {c.disclosure ? <p className="mt-2 text-sm leading-relaxed text-fog-200">{c.disclosure}</p> : null}
                  </div>
                  <span className="shrink-0 text-right">
                    <span className="block text-4xl font-bold tabular-nums text-accent-400">{c.metric.value}</span>
                  </span>
                </div>
                <p className="-mt-2 font-mono text-[11px] uppercase tracking-[0.1em] text-accent-500/80">{c.metric.label}</p>
                <dl className="flex flex-col gap-4">
                  {([
                    ["The problem", c.problem],
                    [whatWeDidLabel, `${c.whatHuiDid} ${whatWeDidNote}`],
                    ["The result", c.result],
                  ] as const).map(([term, text]) => (
                    <div key={term} className="flex items-start gap-2.5">
                      <CircleCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-accent-400" />
                      <div>
                        <dt className="text-sm font-semibold text-fog-100">{term}</dt>
                        <dd className="mt-1 text-sm leading-relaxed text-fog-400">{text}</dd>
                      </div>
                    </div>
                  ))}
                </dl>
                {c.link ? (
                  <div className="mt-auto flex flex-wrap items-center gap-2 pt-2">
                    <Link
                      href={c.link}
                      className="inline-flex h-10 items-center gap-2 rounded-full bg-accent-500 px-5 text-sm font-medium text-ink-950 transition-colors hover:bg-accent-400"
                    >
                      Read the full {c.customer} story
                      <ArrowRight aria-hidden className="size-4" />
                    </Link>
                  </div>
                ) : null}
              </div>
            </article>
          </Reveal>
        ))}
      </div>
    </Section>
  );
}
