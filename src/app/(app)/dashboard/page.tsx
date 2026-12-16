import { Suspense } from "react";
import { DashboardContent } from "@/components/dashboard/dashboard-content";
import { APP_PAD } from "@/components/app/ui";

export default function DashboardPage() {
  return (
    <main className={`mx-auto w-full max-w-6xl flex-1 ${APP_PAD}`}>
      <Suspense fallback={<p role="status" className="text-sm text-fog-400">Loading your sites.</p>}>
        <DashboardContent />
      </Suspense>
    </main>
  );
}
