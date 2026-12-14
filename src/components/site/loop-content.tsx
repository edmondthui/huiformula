import Link from "next/link";
import { Button } from "@/components/ui/button";
import { LoopSettingsForm } from "@/components/site/loop-settings-form";
import { formatDate } from "@/components/site/readout";
import { FullAuditButton } from "@/components/site/full-audit-button";
import { GatedTab } from "@/components/site/gated-tab";
import { NO_KEY_AUDIT_MESSAGE, OVER_CAP_AUDIT_MESSAGE } from "@/lib/audit/paid-copy";
import { buildFullAuditState } from "@/lib/dashboard/full-audit";
import { buildLoopView } from "@/lib/dashboard/loop";
import { PAUSED_SITE_LABEL } from "@/lib/billing/plans";
import { db } from "@/lib/db/client";
import { runDailyNow } from "@/app/sites/[siteId]/loop/actions";

const FLASH: Record<string, { text: string; error?: boolean }> = {
  saved: { text: "Schedule saved." },
  invalid: { text: "That schedule was not valid, so nothing was saved.", error: true },
  started: { text: "Today's check has started." },
  queued: { text: "Today's check is queued and will start shortly." },
  running: { text: "Today's check is running." },
  exists: { text: "Today's check has already run." },
  paused: { text: PAUSED_SITE_LABEL, error: true },
};

/** After "Run a full audit" (`?audit=`). Started goes to the audit's progress page instead. */
const AUDIT_FLASH: Record<string, { text: string; error?: boolean }> = {
  no_key: { text: NO_KEY_AUDIT_MESSAGE, error: true },
  over_cap: { text: `${OVER_CAP_AUDIT_MESSAGE} Nothing was started.`, error: true },
  in_progress: { text: "An audit of this site is already running." },
  not_started: { text: "The full audit could not start. Nothing was charged. Try again.", error: true },
};

const NOT_MEASURED = "Not measured";

function seconds(ms: number | null): string {
  return ms === null ? NOT_MEASURED : `${(ms / 1000).toFixed(1)} s`;
}

function when(iso: string, timezone: string): string {
  return new Date(iso).toLocaleString("en-US", { timeZone: timezone, dateStyle: "medium", timeStyle: "short" }) + ` (${timezone})`;
}

export async function LoopContent({
  params,
  searchParams,
}: {
  params: Promise<{ siteId: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const [{ siteId }, query] = await Promise.all([params, searchParams]);
  return (
    <GatedTab params={params} slug="loop" title="Daily loop">
      <LoopBody
        siteId={siteId}
        flash={typeof query.audit === "string" ? AUDIT_FLASH[query.audit] : typeof query.loop === "string" ? FLASH[query.loop] : undefined}
      />
    </GatedTab>
  );
}

async function LoopBody({ siteId, flash }: { siteId: string; flash?: { text: string; error?: boolean } }) {
  const now = new Date();
  const [view, audit] = await Promise.all([buildLoopView(db, siteId, now), buildFullAuditState(db, siteId, now)]);
  const zones = new Set<string>(["UTC", ...Intl.supportedValuesOf("timeZone"), view.timezone]);
  return (
    <div className="space-y-6">
      {flash ? (
        <p role={flash.error ? "alert" : "status"} className={`text-sm ${flash.error ? "text-destructive" : "text-muted-foreground"}`}>
          {flash.text}
        </p>
      ) : null}
      <LoopSettingsForm
        siteId={siteId}
        initial={{ enabled: view.enabled, timezone: view.timezone, dailyHour: view.dailyHour, everEnabled: view.enabled || view.history.length > 0 }}
        timezones={[...zones].sort()}
      />
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card px-5 py-4 text-sm">
        <div>
          <p className="font-medium">Next run</p>
          <p className="text-muted-foreground">{view.nextRunAt ? when(view.nextRunAt, view.timezone) : "Daily checks are off."}</p>
        </div>
        <form action={runDailyNow.bind(null, siteId)}>
          <Button type="submit" size="sm" variant="outline">
            Run now
          </Button>
        </form>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card px-5 py-4 text-sm">
        <div>
          <p className="font-medium">Full audit</p>
          <p className="text-muted-foreground">On demand, on your AI key.</p>
        </div>
        <FullAuditButton siteId={siteId} state={audit} />
      </div>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <table className="w-full text-left text-sm">
          <caption className="px-5 py-3 text-left font-medium">Run history</caption>
          <thead className="text-muted-foreground">
            <tr>
              <th scope="col" className="px-5 py-2 font-medium">Date</th>
              <th scope="col" className="px-3 py-2 font-medium">Status</th>
              <th scope="col" className="px-3 py-2 font-medium">Crawl</th>
              <th scope="col" className="px-3 py-2 font-medium">Duration</th>
              <th scope="col" className="px-3 py-2 font-medium">Emails</th>
              <th scope="col" className="px-5 py-2 font-medium">Readout</th>
            </tr>
          </thead>
          <tbody>
            {view.history.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-5 py-3 text-muted-foreground">No daily runs yet.</td>
              </tr>
            ) : (
              view.history.map((r) => (
                <tr key={r.runId} className="border-t">
                  <td className="px-5 py-2">{formatDate(r.localDate)}</td>
                  <td className="px-3 py-2 capitalize">{r.status}</td>
                  <td className="px-3 py-2">{r.full === null ? NOT_MEASURED : r.full ? "Full" : "Incremental"}</td>
                  <td className="px-3 py-2">{seconds(r.durationMs)}</td>
                  <td className="px-3 py-2">{r.emails ?? NOT_MEASURED}</td>
                  <td className="px-5 py-2">
                    <Link href={`/sites/${siteId}`} className="text-primary underline-offset-4 hover:underline">
                      Overview
                    </Link>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
