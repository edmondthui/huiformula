import { Suspense } from "react";
import { SiteShell } from "@/components/site/site-shell";
import { APP_PAD } from "@/components/app/ui";

export default function SiteLayout({ params, children }: LayoutProps<"/sites/[siteId]">) {
  return (
    <main className={`mx-auto w-full max-w-6xl flex-1 ${APP_PAD}`}>
      <Suspense fallback={<p role="status" className="text-sm text-fog-400">Loading your site.</p>}>
        <SiteShell params={params}>{children}</SiteShell>
      </Suspense>
    </main>
  );
}
