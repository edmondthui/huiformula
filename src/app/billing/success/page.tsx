import { Suspense } from "react";
import { BillingSuccessContent } from "@/components/billing/success";
import { PAGE_PAD } from "@/components/ui/page-spacing";

export default function BillingSuccessPage() {
  return (
    <main className={`mx-auto w-full max-w-3xl flex-1 ${PAGE_PAD}`}>
      <section className="rounded-xl border bg-card px-5 py-8">
        <Suspense fallback={<p role="status" className="text-muted-foreground">Checking your subscription.</p>}>
          <BillingSuccessContent />
        </Suspense>
      </section>
    </main>
  );
}
