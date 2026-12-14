import { Suspense } from "react";
import { BillingOverview } from "@/components/billing/overview";

export default function BillingPage() {
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 px-5 py-10 sm:py-14">
      <Suspense fallback={<p role="status" className="text-muted-foreground">Loading your billing.</p>}>
        <BillingOverview />
      </Suspense>
    </main>
  );
}
