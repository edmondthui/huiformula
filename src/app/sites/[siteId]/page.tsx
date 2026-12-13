import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { Suspense } from "react";
import { GscCard, parseGscFlash } from "@/components/site/gsc-card";
import { DailyReadoutView, MissedRunBanner, ScoreTrend } from "@/components/site/readout";
import { getSessionUser } from "@/lib/auth/auth";
import { buildSiteView } from "@/lib/daily/view";
import { db } from "@/lib/db/client";
import { listVerifiedProperties } from "@/lib/gsc/properties";
import { selectGscProperty } from "./actions";

// Session, DB, params and searchParams are all request-time data: read only inside this component, under <Suspense>.
async function SiteContent({
  params,
  searchParams,
}: {
  params: Promise<{ siteId: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const [{ siteId }, query] = await Promise.all([params, searchParams]);
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(`/sites/${siteId}`)}`);

  const view = await buildSiteView(db, siteId, user.id, new Date(), user.email);
  if (!view) notFound();

  let properties: string[] | null = null;
  let propertiesFailed = false;
  if (view.gsc.state === "pick_property") {
    try {
      properties = await listVerifiedProperties(db, siteId, user.id);
    } catch {
      propertiesFailed = true;
    }
  }

  return (
    <div className="space-y-6">
      <header>
        <h1 className="font-heading text-2xl font-semibold">{view.domain}</h1>
        <p className="break-all text-sm text-muted-foreground">{view.url}</p>
      </header>
      {view.missedRun ? <MissedRunBanner missedRun={view.missedRun} /> : null}
      {view.latestReadout ? (
        <DailyReadoutView readout={view.latestReadout} />
      ) : (
        <p className="rounded-xl border bg-card px-5 py-4 text-sm text-muted-foreground">
          {view.dailyEnabled ? "No daily readout yet. The first one appears after the next scheduled run." : "Daily checks are not turned on for this site."}
        </p>
      )}
      <ScoreTrend trend={view.scoreTrend} />
      <GscCard
        siteId={siteId}
        domain={view.domain}
        gsc={view.gsc}
        flash={parseGscFlash(query.gsc)}
        properties={properties}
        propertiesFailed={propertiesFailed}
        pickAction={selectGscProperty}
      />
    </div>
  );
}

export default function SitePage(props: PageProps<"/sites/[siteId]">) {
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 px-5 py-10 sm:py-14">
      <Suspense fallback={<p role="status" className="text-muted-foreground">Loading your site.</p>}>
        <SiteContent params={props.params} searchParams={props.searchParams} />
      </Suspense>
    </main>
  );
}
