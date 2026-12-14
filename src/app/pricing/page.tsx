import Link from "next/link";
import { Suspense } from "react";
import { CaseStudyProof } from "@/components/case-study-proof";
import { PlanGrid } from "@/components/pricing/plan-grid";
import { VerifyNotice } from "@/components/pricing/verify-notice";
import { isBillingConfigured } from "@/lib/billing/stripe";
import { PageHeader } from "@/components/ui/section-heading";

export default function PricingPage({ searchParams }: { searchParams: Promise<{ billing?: string }> }) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-5 py-24 sm:py-32 md:px-8">
      <PageHeader eyebrow="Pricing" title="One price per site count. Your AI key, your AI bill." />
      {/* searchParams is request-time data, so it is awaited under the Suspense boundary. */}
      <Suspense fallback={null}>
        <VerifyNotice searchParams={searchParams} />
      </Suspense>
      <p className="mt-6 text-sm text-fog-400">
        Not sure yet?{" "}
        <Link href="/start" className="text-fog-200 underline decoration-accent-500/40 underline-offset-4 transition-colors hover:text-accent-400">
          Run the free audit
        </Link>{" "}
        first. No card needed.
      </p>
      {/* Read when the page renders (at build for this static page): set the Stripe key, then redeploy. */}
      <PlanGrid checkoutOpen={isBillingConfigured()} />
      <p className="mt-8 text-center text-sm text-fog-400">14-day money-back guarantee. Email hello@huiformula.com.</p>
      <CaseStudyProof className="mt-12 border-t border-ink-700/60 pt-6" />
    </main>
  );
}
