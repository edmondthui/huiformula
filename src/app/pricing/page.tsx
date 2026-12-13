import { CaseStudyProof } from "@/components/case-study-proof";
import { WaitlistForm } from "@/components/waitlist-form";

export default function PricingPage() {
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 px-5 py-16">
      <h1 className="font-heading text-4xl font-semibold tracking-tight">Paid plans: coming soon</h1>
      <p className="mt-4 max-w-prose text-lg text-muted-foreground">
        Soon HUI will fix what the audit finds, with your approval, and keep watching your site every day. Leave your email and we
        will tell you the day it opens.
      </p>
      <div className="mt-8"><WaitlistForm /></div>
      <CaseStudyProof className="mt-12 border-t pt-6" />
    </main>
  );
}
