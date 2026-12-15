import { Suspense } from "react";
import { BillingOverview } from "@/components/billing/overview";
import { APP_PAD } from "@/components/app/ui";

export default function BillingPage({ searchParams }: { searchParams: Promise<{ plan?: string }> }) {
  return (
    <main className={`mx-auto w-full max-w-4xl flex-1 ${APP_PAD}`}>
      <Suspense fallback={<p role="status" className="text-sm text-fog-400">Loading your billing.</p>}>
        {/* searchParams is request-time data, so it is awaited under the Suspense boundary. */}
        <BillingOverview searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
