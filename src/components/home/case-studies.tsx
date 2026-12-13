import Image from "next/image";
import { type CaseStudy, caseStudies as allCaseStudies } from "@/content/proof";

/** Customer stories. Renders nothing when there are none; a founder-owned site carries its disclosure. */
export function CaseStudies({ items = allCaseStudies }: { items?: CaseStudy[] }) {
  if (items.length === 0) return null;
  return (
    <section aria-labelledby="stories-heading" className="border-t bg-card">
      <div className="mx-auto w-full max-w-5xl px-5 py-16 sm:py-20">
        <h2 id="stories-heading" className="font-heading text-3xl font-semibold tracking-tight sm:text-4xl">
          How site owners use HUI
        </h2>
        <div className="mt-12 grid gap-12">
          {items.map((c) => (
            <article key={c.customer} className="grid gap-8 md:grid-cols-[0.8fr_1.2fr]">
              <div>
                <Image src={c.logoSrc} alt={`${c.customer} logo`} width={120} height={40} className="h-8 w-auto max-w-32 object-contain" />
                <Image src={c.photoSrc} alt={c.customer} width={480} height={360} className="mt-6 aspect-[4/3] w-full rounded-2xl object-cover" />
                <p className="mt-6">
                  <span className="block font-heading text-4xl font-semibold tabular-nums">{c.metric.value}</span>
                  <span className="text-sm text-muted-foreground">{c.metric.label}</span>
                </p>
              </div>
              <div>
                <h3 className="font-heading text-2xl font-semibold">{c.customer}</h3>
                {c.disclosure ? <p className="mt-2 text-sm text-muted-foreground">{c.disclosure}</p> : null}
                <dl className="mt-6 space-y-5">
                  <div>
                    <dt className="font-medium">The problem</dt>
                    <dd className="mt-1 text-muted-foreground">{c.problem}</dd>
                  </div>
                  <div>
                    <dt className="font-medium">What HUI did</dt>
                    <dd className="mt-1 text-muted-foreground">{c.whatHuiDid}</dd>
                  </div>
                  <div>
                    <dt className="font-medium">The result</dt>
                    <dd className="mt-1 text-muted-foreground">{c.result}</dd>
                  </div>
                </dl>
                {c.link ? (
                  <a href={c.link} className="mt-6 inline-block rounded font-medium underline underline-offset-4 outline-none hover:text-muted-foreground focus-visible:ring-3 focus-visible:ring-ring/50">
                    Read the full {c.customer} story
                  </a>
                ) : null}
              </div>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
