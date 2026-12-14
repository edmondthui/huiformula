import { Suspense } from "react";
import { SiteShell } from "@/components/site/site-shell";
import { PAGE_PAD } from "@/components/ui/page-spacing";

export default function SiteLayout({ params, children }: LayoutProps<"/sites/[siteId]">) {
  return (
    <main className={`mx-auto w-full max-w-3xl flex-1 ${PAGE_PAD}`}>
      <Suspense fallback={<p role="status" className="text-muted-foreground">Loading your site.</p>}>
        <SiteShell params={params}>{children}</SiteShell>
      </Suspense>
    </main>
  );
}
