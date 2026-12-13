import { headers } from "next/headers";
import { notFound } from "next/navigation";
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
      <header>
        <h1 className="font-heading text-2xl font-semibold">{site.domain}</h1>
      </header>
      <SiteTabs siteId={site.id} />
      {children}
    </div>
  );
}
