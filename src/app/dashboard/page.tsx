import { Suspense } from "react";
import { DashboardContent } from "@/components/dashboard/dashboard-content";

export default function DashboardPage() {
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 px-5 py-10 sm:py-14">
      <Suspense fallback={<p role="status" className="text-muted-foreground">Loading your sites.</p>}>
        <DashboardContent />
      </Suspense>
    </main>
  );
}
