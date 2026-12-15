import { CalendarClock, ScanSearch } from "lucide-react";
import Link from "next/link";
import { Badge, Notice, PANEL, TEXT_LINK, type Tone } from "@/components/app/ui";
import { LoopSettingsForm } from "@/components/site/loop-settings-form";
import { formatDate } from "@/components/site/readout";
import { FullAuditButton } from "@/components/site/full-audit-button";
import { GatedTab } from "@/components/site/gated-tab";
import { RunInProgress } from "@/components/site/run-in-progress";
import { RunNowButton } from "@/components/site/run-now-button";
import { NO_KEY_AUDIT_MESSAGE, OVER_CAP_AUDIT_MESSAGE } from "@/lib/audit/paid-copy";
import { buildFullAuditState } from "@/lib/dashboard/full-audit";
import { buildLoopView } from "@/lib/dashboard/loop";
import { PAUSED_SITE_LABEL } from "@/lib/billing/plans";
import { db } from "@/lib/db/client";
import { runDailyNow } from "@/app/(app)/sites/[siteId]/loop/actions";

const FLASH: Record<string, { text: string; error?: boolean }> = {
  saved: { text: "Schedule saved." },
  invalid: { text: "That schedule was not valid, so nothing was saved.", error: true },
  exists: { text: "Today's check has already run. Its report is on the Overview." },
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

const RUN_TONE: Record<string, Tone> = { succeeded: "success", failed: "danger", running: "info", queued: "info", skipped: "warning" };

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
  const active = view.todayRun && (view.todayRun.status === "queued" || view.todayRun.status === "running") ? view.todayRun.status : null;
  const finishedToday = view.todayRun?.status === "succeeded" ? view.todayRun : null;
  const zones = new Set<string>(["UTC", ...Intl.supportedValuesOf("timeZone"), view.timezone]);
  return (
    <div className="space-y-6">
      {flash ? (
        <Notice role={flash.error ? "alert" : "status"} tone={flash.error ? "danger" : "success"}>
          {flash.text}
        </Notice>
      ) : null}
      {active ? <RunInProgress status={active} /> : null}
      {finishedToday ? (
        <Notice role="status" tone="success" title="Today's check is done.">
          <Link href={`/sites/${siteId}?run=${finishedToday.runId}#daily-report`} className={TEXT_LINK}>
            See the report on the Overview
          </Link>
        </Notice>
      ) : null}
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <LoopSettingsForm
            siteId={siteId}
            initial={{ enabled: view.enabled, timezone: view.timezone, dailyHour: view.dailyHour, everEnabled: view.enabled || view.history.length > 0 }}
            timezones={[...zones].sort()}
          />
        </div>
        <div className="space-y-4">
          <div className={`${PANEL} space-y-3 px-5 py-4 text-sm`}>
            <div className="flex items-center gap-2 text-fog-400">
              <CalendarClock aria-hidden className="size-4" />
              <p className="font-medium text-fog-100">Next run</p>
            </div>
            <p className="text-fog-300">{view.nextRunAt ? when(view.nextRunAt, view.timezone) : "Daily checks are off."}</p>
            {active ? null : <RunNowButton action={runDailyNow.bind(null, siteId)} />}
          </div>
          <div className={`${PANEL} space-y-3 px-5 py-4 text-sm`}>
            <div className="flex items-center gap-2 text-fog-400">
              <ScanSearch aria-hidden className="size-4" />
              <p className="font-medium text-fog-100">Full audit</p>
            </div>
            <p className="text-fog-400">On demand, on your AI key.</p>
            <FullAuditButton siteId={siteId} state={audit} />
          </div>
        </div>
      </div>
      <div className={`${PANEL} overflow-hidden`}>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="border-b border-ink-700/80 px-5 py-3.5 text-left text-[15px] font-semibold text-fog-100">Run history</caption>
            <thead className="bg-ink-950/40 text-xs text-fog-400">
              <tr>
                <th scope="col" className="px-5 py-2.5 font-medium">Date</th>
                <th scope="col" className="px-3 py-2.5 font-medium">Status</th>
                <th scope="col" className="px-3 py-2.5 font-medium">Crawl</th>
                <th scope="col" className="px-3 py-2.5 text-right font-medium">Duration</th>
                <th scope="col" className="px-3 py-2.5 text-right font-medium">Emails</th>
                <th scope="col" className="px-5 py-2.5 font-medium">Readout</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ink-700/60">
              {view.history.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-5 py-6 text-fog-400">No daily runs yet.</td>
                </tr>
              ) : (
                view.history.map((r) => (
                  <tr key={r.runId} className="transition-colors duration-150 hover:bg-ink-800/40">
                    <td className="whitespace-nowrap px-5 py-2.5 text-fog-100">{formatDate(r.localDate)}</td>
                    <td className="px-3 py-2.5">
                      <Badge tone={RUN_TONE[r.status] ?? "neutral"} dot className="capitalize">{r.status}</Badge>
                    </td>
                    <td className="px-3 py-2.5 text-fog-300">{r.full === null ? NOT_MEASURED : r.full ? "Full" : "Incremental"}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums text-fog-300">{seconds(r.durationMs)}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums text-fog-300">{r.emails ?? NOT_MEASURED}</td>
                    <td className="px-5 py-2.5">
                      {r.status === "succeeded" ? (
                        <Link href={`/sites/${siteId}?run=${r.runId}#daily-report`} className={TEXT_LINK}>
                          View report
                        </Link>
                      ) : (
                        <span className="text-fog-500">None</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
