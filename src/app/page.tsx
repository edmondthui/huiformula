import { CircleCheck } from "lucide-react";
import { Suspense } from "react";
import { CaseStudyProof } from "@/components/case-study-proof";
import { AuditCta } from "@/components/home/audit-cta";
import { Benefits } from "@/components/home/benefits";
import { CaseStudies } from "@/components/home/case-studies";
import { ExampleReport } from "@/components/home/example-report";
import { Faq } from "@/components/home/faq";
import { FinalCta } from "@/components/home/final-cta";
import { HowItWorks } from "@/components/home/how-it-works";
import { Reveal } from "@/components/reveal";
import { Eyebrow } from "@/components/ui/eyebrow";
import { UrlForm } from "@/components/url-form";
import { UrlFormFromQuery } from "@/components/url-form-from-query";

const POINTS = [
  "Finds what stops Google from showing your pages, including slow load times",
  "Fixes it, but only after you say OK",
  "Writes and publishes new articles for your site",
];

/**
 * Homepage. One goal: start the free audit. Every CTA on the page is the same action, wording and
 * color (the `cta` button variant). Order follows design.md §4: hero → proof (case study) → why
 * (benefits) → process (daily loop) → objections → closing CTA.
 */
export default function Home() {
  return (
    <main className="flex flex-1 flex-col">
      <section
        id="audit"
        aria-labelledby="hero-heading"
        className="relative flex min-h-[calc(100svh-var(--nav-height))] items-center overflow-hidden"
      >
        <div
          aria-hidden
          className="pointer-events-none absolute left-1/2 top-1/4 -z-10 size-[54rem] -translate-x-1/2 opacity-40 blur-[120px]"
          style={{ background: "conic-gradient(from 140deg at 50% 50%, rgba(155,253,92,0.22), rgba(45,212,191,0.10), rgba(4,7,10,0) 60%)" }}
        />
        <div className="mx-auto w-full max-w-7xl px-5 py-16 md:px-8">
          <div className="grid items-center gap-12 lg:grid-cols-[1.08fr_0.92fr] lg:gap-14">
            <div className="flex flex-col items-start gap-7">
              <Reveal y={12}>
                <Eyebrow>Free SEO audit · No card, no AI key</Eyebrow>
              </Reveal>
              <h1 id="hero-heading" className="max-w-2xl text-[2.8rem] font-bold leading-[1.03] tracking-[-0.04em] sm:text-6xl lg:text-[4rem] xl:text-[4.5rem]">
                Get found on Google <span className="text-gradient-accent">without doing the SEO</span> yourself.
              </h1>
              <Reveal y={16} delay={80}>
                <p className="max-w-xl text-lg font-medium leading-relaxed text-fog-300 sm:text-xl">
                  Every day, HUI finds what&apos;s stopping Google from showing your pages, fixes it, and writes new articles for your
                  site.{" "}
                  <span className="font-semibold text-fog-100">You approve each change, or let it run on autopilot.</span>
                </p>
              </Reveal>
              <Reveal as="ul" className="flex flex-col gap-2.5" delay={140}>
                {POINTS.map((p) => (
                  <li key={p} className="flex items-center gap-2.5 text-[15px] font-semibold text-fog-200">
                    <CircleCheck aria-hidden className="size-[18px] shrink-0 text-accent-400" />
                    {p}
                  </li>
                ))}
              </Reveal>
              <Reveal y={16} delay={200} className="w-full">
                <Suspense fallback={<UrlForm />}>
                  <UrlFormFromQuery />
                </Suspense>
                <p className="mt-3 px-1 text-sm text-fog-500">
                  Free. No card. No AI key needed for the audit. You&apos;ll confirm your email first.
                </p>
              </Reveal>
              <Reveal delay={260} className="w-full max-w-xl">
                <dl className="grid w-full max-w-sm grid-cols-2 gap-x-8 gap-y-6 border-t border-ink-700/60 pt-8">
                  <div className="flex flex-col gap-1">
                    <dt className="order-2 text-xs text-fog-500">steps, repeated every day</dt>
                    <dd className="order-1 text-2xl font-bold tabular-nums text-fog-100">5</dd>
                  </div>
                  <div className="flex flex-col gap-1">
                    <dt className="order-2 text-xs text-fog-500">markup on your AI bill</dt>
                    <dd className="order-1 text-2xl font-bold tabular-nums text-fog-100">0%</dd>
                  </div>
                </dl>
                <CaseStudyProof className="mt-6" />
              </Reveal>
            </div>
            <Reveal y={30} delay={150}>
              <ExampleReport />
            </Reveal>
          </div>
        </div>
        <div aria-hidden className="absolute inset-x-0 bottom-7 hidden justify-center lg:flex">
          <span className="flex flex-col items-center gap-2 text-[11px] uppercase tracking-[0.2em] text-fog-500">
            Scroll
            <span className="h-8 w-px bg-gradient-to-b from-accent-500/60 to-transparent" />
          </span>
        </div>
      </section>

      <CaseStudies />

      <Benefits />

      <HowItWorks />

      <div className="mx-auto flex w-full max-w-7xl flex-col items-center gap-3 px-5 pb-8 text-center md:px-8">
        <AuditCta />
        <p className="text-sm text-fog-500">Start with the audit. It&apos;s free and takes a few minutes.</p>
      </div>

      <Faq />

      <FinalCta />
    </main>
  );
}
