import Link from "next/link";
import { Suspense } from "react";
import { HeaderNav, HeaderNavFallback } from "./header-nav";

export function SiteHeader() {
  return (
    <header className="border-b bg-background/80">
      <div className="mx-auto flex h-14 w-full max-w-5xl items-center justify-between px-5">
        <Link href="/" className="font-heading text-xl font-bold tracking-tight outline-none focus-visible:ring-3 focus-visible:ring-ring/50 rounded">
          HUI
        </Link>
        <Suspense fallback={<HeaderNavFallback />}>
          <HeaderNav />
        </Suspense>
      </div>
    </header>
  );
}
