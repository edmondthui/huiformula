import { headers } from "next/headers";
import { Suspense } from "react";
import { getSessionUser } from "@/lib/auth/auth";
import { AuthNavLink } from "./auth-nav-link";
import { HeaderNav, HeaderNavFallback } from "./header-nav";

async function HeaderNavWithSession() {
  const user = await getSessionUser(await headers());
  return (
    <HeaderNav
      signedIn={Boolean(user)}
      authPill={<AuthNavLink variant="pill" />}
      authMenuItem={<AuthNavLink variant="menu" />}
    />
  );
}

/** Fixed floating pill nav (design.md §3 Header). */
export function SiteHeader() {
  return (
    <Suspense fallback={<HeaderNavFallback />}>
      <HeaderNavWithSession />
    </Suspense>
  );
}
