import { Suspense } from "react";
import { DashboardContent } from "@/components/dashboard/dashboard-content";

export default function DashboardPage({ searchParams }: { searchParams: Promise<{ add?: string; site?: string; limit?: string; url?: string }> }) {
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 px-5 py-10 sm:py-14 short:py-5 tiny:py-3 squat:py-5">
      <Suspense fallback={<p role="status" className="text-muted-foreground">Loading your sites.</p>}>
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
