import Link from "next/link";
import { scoreHue } from "@/components/report/labels";
import { formatDate } from "@/components/site/readout";
import { PAUSED_SITE_LABEL } from "@/lib/billing/plans";
import type { SiteCard as SiteCardData } from "@/lib/dashboard/sites";

function ScoreLine({ card }: { card: SiteCardData }) {
  if (!card.score) return <p className="text-sm text-muted-foreground">Not scored yet</p>;
  const { value, partial, source, at } = card.score;
  if (value === null) {
    return (
      <div className="text-sm">
        <p className="font-medium">{source === "audit" ? "No score" : "No score today"}</p>
        <p className="text-muted-foreground">{card.scoreReason ?? "Not measured"}</p>
      </div>
    );
  }
  return (
    <p className="flex flex-wrap items-baseline gap-x-2 text-sm text-muted-foreground">
      <span className="font-heading text-2xl font-semibold tabular-nums" style={{ color: `hsl(${scoreHue(value)} 70% 60%)` }}>
        {value}
      </span>
      <span>/ 100{partial ? " (partial)" : ""}</span>
      <span>{source === "daily" ? "Daily check" : "Audit"}, {formatDate(at)}</span>
    </p>
  );
}

function dailyLabel(daily: SiteCardData["daily"]): string {
  if (!daily.enabled) return "Daily checks off";
  const when = daily.lastRunAt ? ` (${formatDate(daily.lastRunAt)})` : "";
  if (!daily.lastRunStatus) return "Daily checks on, no run yet";
  return `Daily checks on, last run ${daily.lastRunStatus}${when}`;
}

export function SiteCard({ card }: { card: SiteCardData }) {
  return (
    <li className="rounded-xl border bg-card px-5 py-4 tiny:py-3">
      <h2 className="font-heading text-lg font-semibold">
        <Link href={`/sites/${card.siteId}`} className="break-all underline-offset-4 hover:underline">
          {card.domain}
        </Link>
      </h2>
      {card.paused ? (
        <p className="mt-1 inline-flex rounded-full border px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
          {PAUSED_SITE_LABEL}
        </p>
      ) : null}
      <div className="mt-2">
        <ScoreLine card={card} />
      </div>
      <ul className="mt-3 space-y-1 text-sm text-muted-foreground">
        <li>{dailyLabel(card.daily)}</li>
        {card.daily.missed ? (
          <li role="alert" className="font-medium text-destructive">Missed a scheduled daily run</li>
        ) : null}
        <li>{card.gscConnected ? "Search Console connected" : "Search Console not connected"}</li>
        {card.toReview > 0 ? (
          <li>
            <Link href={`/sites/${card.siteId}/queue`} className="font-medium text-foreground underline underline-offset-4">
              {card.toReview} to review
            </Link>
          </li>
        ) : null}
      </ul>
      {card.latestAuditRunId ? (
        <p className="mt-3 text-sm">
          <Link href={`/audits/${card.latestAuditRunId}`} className="font-medium underline underline-offset-4">View report</Link>
        </p>
      ) : null}
    </li>
  );
}
