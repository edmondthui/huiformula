import { Suspense } from "react";
import { HeaderNav, HeaderNavFallback } from "./header-nav";

/** Fixed floating pill nav (design.md §3 Header). */
export function SiteHeader() {
  return (
    <Suspense fallback={<HeaderNavFallback />}>
      <HeaderNav />
    </Suspense>
  );
}
