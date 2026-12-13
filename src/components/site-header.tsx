import { Suspense } from "react";
import { AuthNavLink } from "./auth-nav-link";
import { HeaderNav, HeaderNavFallback } from "./header-nav";

/** Fixed floating pill nav (design.md §3 Header). */
export function SiteHeader() {
  return (
    <Suspense fallback={<HeaderNavFallback />}>
      <HeaderNav authPill={<AuthNavLink variant="pill" />} authMenuItem={<AuthNavLink variant="menu" />} />
    </Suspense>
  );
}
