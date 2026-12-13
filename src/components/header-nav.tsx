"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const LINK = "rounded hover:text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50";

/**
 * The homepage has one goal (start the free audit), so its header carries a single quiet
 * secondary link. Other pages keep the full set.
 */
export function HeaderNav() {
  const isHome = usePathname() === "/";
  return (
    <nav aria-label="Main" className="flex items-center gap-5 text-sm text-muted-foreground">
      {isHome ? null : <Link href="/pricing" className={LINK}>Pricing</Link>}
      <Link href="/sign-in" className={LINK}>Sign in</Link>
    </nav>
  );
}

/** Rendered while the pathname resolves (dynamic routes under cacheComponents). */
export function HeaderNavFallback() {
  return (
    <nav aria-label="Main" className="flex items-center gap-5 text-sm text-muted-foreground">
      <Link href="/sign-in" className={LINK}>Sign in</Link>
    </nav>
  );
}
