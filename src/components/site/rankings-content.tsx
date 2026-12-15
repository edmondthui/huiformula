import Link from "next/link";
import { GatedTab } from "@/components/site/gated-tab";
import { RankingsTable } from "@/components/site/rankings-table";
import { formatDate } from "@/components/site/readout";
import { buildRankings } from "@/lib/dashboard/rankings";
import { db } from "@/lib/db/client";

export async function RankingsContent({ params }: { params: Promise<{ siteId: string }> }) {
  const { siteId } = await params;
  return (
    <GatedTab params={params} slug="rankings" title="Rankings">
      <RankingsBody siteId={siteId} />
    </GatedTab>
  );
}

const NOTE = "rounded-2xl border border-dashed border-ink-600 px-5 py-8 text-sm text-fog-400";

async function RankingsBody({ siteId }: { siteId: string }) {
  const view = await buildRankings(db, siteId);
  if (view.state === "not_connected") {
    return (
      <p className={NOTE}>
        Connect Search Console in{" "}
        <Link href={`/sites/${siteId}/settings`} className="font-medium text-accent-400 underline-offset-4 hover:underline">
          Settings
        </Link>{" "}
        to see the search terms people find you with, your average position for each, and what changed since the previous period.
      </p>
    );
  }
  if (view.state === "no_data_yet") return <p className={NOTE}>Search Console data appears after the next daily check.</p>;
  return (
    <div className="space-y-3">
      {view.window ? (
        <p className="text-sm text-fog-400">
          {formatDate(view.window.start)} to {formatDate(view.window.end)}. Positions are the average position over this period.
        </p>
      ) : null}
      <RankingsTable rows={view.rows} truncated={view.truncated} />
    </div>
  );
}
