import { Suspense } from "react";
import { DashboardContent } from "@/components/dashboard/dashboard-content";
import { APP_PAD } from "@/components/app/ui";

export default function DashboardPage({ searchParams }: { searchParams: Promise<{ add?: string; site?: string; limit?: string; url?: string }> }) {
  return (
    <main className={`mx-auto w-full max-w-6xl flex-1 ${APP_PAD}`}>
      <Suspense fallback={<p role="status" className="text-sm text-fog-400">Loading your sites.</p>}>
        <DashboardWithParams searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

// searchParams is request-time data, so it is awaited under the Suspense boundary.
async function DashboardWithParams({ searchParams }: { searchParams: Promise<{ add?: string; site?: string; limit?: string; url?: string }> }) {
  const { add, site, limit, url } = await searchParams;
  return <DashboardContent add={{ reason: add, site, limit, url }} />;
}
