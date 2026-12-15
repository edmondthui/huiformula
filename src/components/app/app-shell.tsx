import { asc, eq } from "drizzle-orm";
import { headers } from "next/headers";
import { Suspense, type ReactNode } from "react";
import { AppSidebar, SidebarSiteLinks } from "@/components/app/app-sidebar";
import { getSessionUser } from "@/lib/auth/auth";
import { db } from "@/lib/db/client";
import { sites } from "@/lib/db/schema";

/** The signed-in user's sites, by domain. Request-time data: rendered only under <Suspense>. */
async function SidebarSites() {
  const user = await getSessionUser(await headers());
  if (!user) return null;
  const rows = await db
    .select({ id: sites.id, domain: sites.domain })
    .from(sites)
    .where(eq(sites.accountId, user.id))
    .orderBy(asc(sites.domain));
  return <SidebarSiteLinks sites={rows} />;
}

function SitesSkeleton() {
  return (
    <div aria-hidden className="space-y-1.5 px-2.5 py-1">
      <div className="h-4 w-32 rounded bg-ink-800" />
      <div className="h-4 w-24 rounded bg-ink-800" />
    </div>
  );
}

/** Same footprint as the sidebar (desktop rail, mobile top bar) so the page doesn't shift when it streams in. */
function SidebarFallback() {
  return (
    <>
      <div aria-hidden className="fixed inset-y-0 left-0 z-30 hidden w-60 border-r border-ink-700/80 bg-ink-900 lg:block" />
      <div aria-hidden className="sticky top-0 z-30 h-14 border-b border-ink-700/80 bg-ink-900 lg:hidden" />
    </>
  );
}

/**
 * Frame for every signed-in page (/dashboard, /sites/*, /account/*). `data-app-shell` tells
 * globals.css to hide the marketing header and footer and drop the header offset.
 */
export function AppShell({ children }: { children: ReactNode }) {
  return (
    <div data-app-shell className="relative isolate flex min-h-dvh flex-1 flex-col bg-ink-950 lg:pl-60">
      {/* AppSidebar reads usePathname(), which is request-time data: Next 16 needs it under <Suspense> to prerender. */}
      <Suspense fallback={<SidebarFallback />}>
        <AppSidebar
          sitesSlot={
            <Suspense fallback={<SitesSkeleton />}>
              <SidebarSites />
            </Suspense>
          }
        />
      </Suspense>
      <div className="flex flex-1 flex-col">{children}</div>
    </div>
  );
}
