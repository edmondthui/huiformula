import { CaseStudyProof } from "@/components/case-study-proof";
import { PageHeader } from "@/components/ui/section-heading";
import { WaitlistForm } from "@/components/waitlist-form";

export default function PricingPage() {
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 px-5 py-24 sm:py-32 md:px-8">
      <PageHeader
        eyebrow="Pricing"
        title="Paid plans: coming soon"
        intro="Soon HUI will fix what the audit finds, with your approval, and keep watching your site every day. Leave your email and we will tell you the day it opens."
      />
      <div className="card-hairline glass mt-10 rounded-3xl p-6 sm:p-8">
        <WaitlistForm />
      </div>
      <CaseStudyProof className="mt-12 border-t border-ink-700/60 pt-6" />
    </main>
  );
}
