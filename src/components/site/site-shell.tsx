import { ArrowUpRight, ChevronLeft } from "lucide-react";
import { headers } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AppPageHeader } from "@/components/app/ui";
import { SiteTabs } from "@/components/site/site-tabs";
import { getSessionUser } from "@/lib/auth/auth";
import { getOwnedSite } from "@/lib/dashboard/owned-site";
import { db } from "@/lib/db/client";

// Session, DB and params are request-time data: read only inside this component, under <Suspense>.
export async function SiteShell({ params, children }: { params: Promise<{ siteId: string }>; children: React.ReactNode }) {
  const { siteId } = await params;
  const user = await getSessionUser(await headers());
  // Signed out: each tab page redirects to sign-in with its own path as `next`.
  if (!user) return <>{children}</>;
  const site = await getOwnedSite(db, siteId, user.id);
  if (!site) notFound();
  return (
    <div className="space-y-6">
      <header className="space-y-5">
        <AppPageHeader
          eyebrow={
            <Link href="/dashboard" className="inline-flex items-center gap-1 rounded-md transition-colors duration-150 hover:text-fog-100">
              <ChevronLeft aria-hidden className="size-4" />
              All sites
            </Link>
          }
          title={site.domain}
          actions={
            site.url ? (
              <a
                href={site.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-9 items-center gap-1.5 rounded-full border border-ink-600 px-4 text-sm text-fog-300 transition-colors duration-150 hover:border-ink-500 hover:text-fog-100"
              >
                Visit site
                <ArrowUpRight aria-hidden className="size-4" />
              </a>
            ) : null
          }
        />
        <SiteTabs siteId={site.id} />
      </header>
      {children}
    </div>
  );
}
