import { Suspense } from "react";
import { DashboardLink } from "./dashboard-link";
import { HeaderNav, HeaderNavFallback } from "./header-nav";

/** Fixed floating pill nav (design.md §3 Header). */
export function SiteHeader() {
  return (
    <Suspense fallback={<HeaderNavFallback />}>
      <HeaderNav
        dashboardLink={
          <Suspense fallback={null}>
            <DashboardLink />
          </Suspense>
        }
      />
    </Suspense>
  );
}
