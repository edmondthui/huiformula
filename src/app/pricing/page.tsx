import Link from "next/link";
import { Suspense } from "react";
import { CaseStudyProof } from "@/components/case-study-proof";
import { PlanGrid } from "@/components/pricing/plan-grid";
import { VerifyNotice } from "@/components/pricing/verify-notice";
import { Eyebrow } from "@/components/ui/eyebrow";
import { isBillingConfigured } from "@/lib/billing/stripe";
import { PAGE_PAD } from "@/components/ui/page-spacing";

/** PageHeader's format, with the short-screen variants so the plan cards' prices and buttons stay above the fold. */
function PricingHeader() {
  return (
    <div className="flex max-w-2xl flex-col items-start gap-5 short:gap-3 tiny:gap-2 squat:gap-3">
      <Eyebrow className="tiny:hidden squat:hidden">Pricing</Eyebrow>
      <h1 className="text-4xl font-semibold leading-[1.08] tracking-[-0.035em] sm:text-5xl short:text-[2.75rem] tiny:text-4xl squat:text-[2rem]">
        One price per site count. <span className="text-fog-400">Your AI key, your AI bill.</span>
      </h1>
      <p className="text-base leading-relaxed text-fog-400 short:text-sm squat:text-sm">
        Not sure yet?{" "}
        <Link href="/start" className="text-fog-200 underline decoration-accent-500/40 underline-offset-4 transition-colors hover:text-accent-400">
          Run the free audit
        </Link>{" "}
        first. No card needed.
      </p>
    </div>
  );
}

export default function PricingPage({ searchParams }: { searchParams: Promise<{ billing?: string }> }) {
  return (
    <main className={`mx-auto w-full max-w-6xl flex-1 ${PAGE_PAD}`}>
      {/* Read when the page renders (at build for this static page): set the Stripe key, then redeploy. */}
      <PlanGrid
        checkoutOpen={isBillingConfigured()}
        header={<PricingHeader />}
        notice={
          // searchParams is request-time data, so it is awaited under the Suspense boundary.
          <Suspense fallback={null}>
            <VerifyNotice searchParams={searchParams} />
          </Suspense>
        }
      />
      <p className="mt-8 text-center text-sm text-fog-400">
        Full refund of your first payment if you ask within 14 days: email hello@huiformula.com. After that, cancelling stops future
        renewals. See the{" "}
        <Link href="/terms" className="text-fog-200 underline decoration-accent-500/40 underline-offset-4 transition-colors hover:text-accent-400">
          Terms
        </Link>
        .
      </p>
      <CaseStudyProof className="mt-12 border-t border-ink-700/60 pt-6" />
    </main>
  );
}
