import { headers } from "next/headers";
import Link from "next/link";
import { Suspense } from "react";
import { getSessionUser } from "@/lib/auth/auth";

export type AuthNavVariant = "pill" | "menu";

// Same look and responsive visibility as the nav's other links: the pill hides below sm, the menu item is a pill row.
const CLASS: Record<AuthNavVariant, { signIn: string; dashboard: string }> = {
  pill: {
    signIn: "hidden h-9 items-center rounded-full border border-ink-600 px-4 text-sm text-fog-300 transition-colors hover:border-accent-500/40 hover:text-accent-400 sm:flex",
    dashboard: "hidden h-9 items-center rounded-full border border-accent-500/30 px-4 text-sm text-accent-300 transition-colors hover:text-accent-200 sm:flex",
  },
  menu: {
    signIn: "inline-flex items-center whitespace-nowrap rounded-full border border-transparent px-4 py-2 text-sm text-fog-400 transition-colors hover:text-fog-100",
    dashboard: "inline-flex items-center whitespace-nowrap rounded-full border border-accent-500/30 px-4 py-2 text-sm text-accent-300 transition-colors hover:text-accent-200",
  },
};

/** Static Sign in link: the Suspense fallback, so the shell never depends on the session. */
export function SignInLink({ variant, onNavigate }: { variant: AuthNavVariant; onNavigate?: () => void }) {
  return <Link href="/sign-in" onClick={onNavigate} className={CLASS[variant].signIn}>Sign in</Link>;
}

async function AuthNavLinkInner({ variant }: { variant: AuthNavVariant }) {
  const user = await getSessionUser(await headers());
  if (!user) return <SignInLink variant={variant} />;
  return <Link href="/dashboard" className={CLASS[variant].dashboard}>Dashboard</Link>;
}

/** Dashboard when signed in, Sign in otherwise. Reads the session under its own Suspense. */
export function AuthNavLink({ variant }: { variant: AuthNavVariant }) {
  return (
    <Suspense fallback={<SignInLink variant={variant} />}>
      <AuthNavLinkInner variant={variant} />
    </Suspense>
  );
}
