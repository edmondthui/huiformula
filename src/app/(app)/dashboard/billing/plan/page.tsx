import { Suspense } from "react";
import { APP_PAD } from "@/components/app/ui";
import { PlanPickerContent } from "@/components/billing/plan-picker-content";

export default function BillingPlanPage(props: PageProps<"/dashboard/billing/plan">) {
  return (
    <main className={`mx-auto w-full max-w-3xl flex-1 ${APP_PAD}`}>
      <Suspense fallback={<p role="status" className="text-sm text-fog-400">Loading the plans.</p>}>
        {/* Session, cookies and searchParams are request-time data, read under the Suspense boundary. */}
        <PlanPickerContent searchParams={props.searchParams} />
      </Suspense>
    </main>
  );
}
