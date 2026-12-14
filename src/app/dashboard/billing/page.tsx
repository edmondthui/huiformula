import { Suspense } from "react";
import { BillingOverview } from "@/components/billing/overview";
import { PAGE_PAD } from "@/components/ui/page-spacing";

export default function BillingPage({ searchParams }: { searchParams: Promise<{ plan?: string }> }) {
  return (
    <main className={`mx-auto w-full max-w-3xl flex-1 ${PAGE_PAD}`}>
      <Suspense fallback={<p role="status" className="text-muted-foreground">Loading your billing.</p>}>
        {/* searchParams is request-time data, so it is awaited under the Suspense boundary. */}
        <BillingOverview searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
