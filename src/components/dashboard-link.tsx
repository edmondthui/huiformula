import { headers } from "next/headers";
import Link from "next/link";
import { getSessionUser } from "@/lib/auth/auth";

/** Header link for signed-in users; renders nothing when signed out. Wrap in <Suspense>. */
export async function DashboardLink() {
  const user = await getSessionUser(await headers());
  if (!user) return null;
  return (
    <Link
      href="/dashboard"
      className="flex h-9 items-center rounded-full border border-accent-500/30 px-4 text-sm text-accent-300 transition-colors hover:text-accent-200"
    >
      Dashboard
    </Link>
  );
}
