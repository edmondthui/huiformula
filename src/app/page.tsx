import { Suspense } from "react";
import { AuditCta } from "@/components/home/audit-cta";
import { Benefits } from "@/components/home/benefits";
import { CaseStudyProof } from "@/components/case-study-proof";
import { CaseStudies } from "@/components/home/case-studies";
import { ExampleReport } from "@/components/home/example-report";
import { Faq } from "@/components/home/faq";
import { FinalCta } from "@/components/home/final-cta";
import { HowItWorks } from "@/components/home/how-it-works";
import { UrlForm } from "@/components/url-form";
import { UrlFormFromQuery } from "@/components/url-form-from-query";

/**
 * Homepage. One goal: start the free audit. Every CTA on the page is the same action, wording and
 * color (the `cta` button variant). Order: what it does → how it works → benefits with proof →
 * customer stories (hidden when there are none) → objections → repeat the CTA.
 */
export default function Home() {
  return (
    <main className="flex-1">
      <section id="audit" aria-labelledby="hero-heading" className="mx-auto grid w-full max-w-5xl scroll-mt-8 gap-12 px-5 pb-20 pt-14 sm:pt-20 lg:grid-cols-[1.15fr_0.85fr] lg:items-center">
        <div>
          <h1 id="hero-heading" className="text-balance font-heading text-[2.6rem] font-semibold leading-[1.04] tracking-tight sm:text-6xl">
            Get found on Google without doing the SEO yourself.
          </h1>
          <p className="mt-5 max-w-xl text-pretty text-lg leading-relaxed text-muted-foreground">
            Every day, HUI finds what&apos;s stopping Google from showing your pages, fixes it, and writes new articles for your
            site. You approve each change, or let it run on autopilot.
          </p>
          <div className="mt-8">
            <Suspense fallback={<UrlForm />}>
              <UrlFormFromQuery />
            </Suspense>
            <p className="mt-3 text-sm text-muted-foreground">
              Free. No card. No AI key needed for the audit. You&apos;ll confirm your email first.
            </p>
            <CaseStudyProof className="mt-6 max-w-xl border-t pt-5" />
          </div>
        </div>
        <ExampleReport />
      </section>

      <HowItWorks />

      <Benefits />

      <div className="mx-auto flex w-full max-w-5xl flex-col items-start gap-3 px-5 pb-20 sm:flex-row sm:items-center sm:gap-6">
        <AuditCta />
        <p className="text-sm text-muted-foreground">Start with the audit. It&apos;s free and takes a few minutes.</p>
      </div>

      <CaseStudies />

      <Faq />

      <FinalCta />
    </main>
  );
}
