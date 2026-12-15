import { ArrowRight } from "lucide-react";
import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { AuditCta } from "@/components/home/audit-cta";
import { Eyebrow } from "@/components/ui/eyebrow";
import { PAGE_PAD } from "@/components/ui/page-spacing";
import { caseStudies } from "@/content/proof";

export const metadata: Metadata = {
  title: "Case studies | HUI",
  description: "What HUI's daily SEO loop did for real sites, with numbers from Search Console and store reports.",
};

/** Index of every published case study. Figures come only from `src/content/proof.ts`. */
export default function CaseStudiesIndex() {
  const published = caseStudies.filter((c) => c.link);
  return (
    <main className={`mx-auto w-full max-w-5xl flex-1 ${PAGE_PAD}`}>
      <Eyebrow>Case studies</Eyebrow>
      <h1 className="mt-6 text-4xl font-semibold leading-[1.08] tracking-[-0.035em] sm:text-5xl">How site owners use HUI</h1>
      <p className="mt-4 max-w-2xl leading-relaxed text-fog-400">
        Real numbers from Search Console and store reports, with nothing rounded up. Each story says where its figures come from.
      </p>

      <ul className="mt-10 grid gap-5 md:grid-cols-2">
        {published.map((c) => (
          <li key={c.customer}>
            <Link
              href={c.link!}
              className="card-hairline glass group flex h-full flex-col overflow-hidden rounded-3xl transition-colors hover:border-accent-500/40"
            >
              {/* Whole image, uncropped and uncovered; a fixed frame keeps side-by-side cards level. */}
              <div className="flex flex-col gap-4 bg-ink-900/60 p-4 sm:p-5">
                <div className="flex items-center justify-between">
                  <span className="glass-strong rounded-full px-3 py-1 text-[11px] font-medium text-fog-200">{c.category}</span>
                  <span className="rounded-full bg-fog-100 px-3 py-1.5">
                    <Image src={c.logoSrc} alt={`${c.customer} logo`} width={120} height={40} className="h-5 w-auto max-w-24 object-contain" />
                  </span>
                </div>
                <div className="relative aspect-[16/10] overflow-hidden rounded-2xl">
                  <Image
                    src={c.photoSrc}
                    alt=""
                    fill
                    sizes="(min-width: 768px) 480px, 100vw"
                    className="object-contain transition-transform duration-700 group-hover:scale-[1.02]"
                  />
                </div>
              </div>
              <div className="flex flex-1 flex-col gap-3 p-6">
                <div className="flex items-baseline justify-between gap-4">
                  <h2 className="text-2xl font-semibold text-fog-100">{c.customer}</h2>
                  <span className="text-3xl font-bold tabular-nums text-accent-400">{c.metric.value}</span>
                </div>
                <p className="font-mono text-[11px] uppercase tracking-[0.1em] text-accent-500/80">{c.metric.label}</p>
                <p className="text-sm leading-relaxed text-fog-400">{c.result}</p>
                {c.disclosure ? <p className="text-sm leading-relaxed text-fog-500">{c.disclosure}</p> : null}
                <span className="mt-auto inline-flex items-center gap-2 pt-2 text-sm font-medium text-accent-300 group-hover:text-accent-200">
                  Read the {c.customer} story
                  <ArrowRight aria-hidden className="size-4" />
                </span>
              </div>
            </Link>
          </li>
        ))}
      </ul>

      <div className="mt-14 flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:gap-6">
        <AuditCta href="/#audit" />
        <p className="text-sm text-muted-foreground">See what HUI finds on your site. The audit is free.</p>
      </div>
    </main>
  );
}
