import { cn } from "cn";
import { AlertTriangle, CalendarClock, ChevronRight, Search } from "lucide-react";
import Link from "next/link";
import { Badge, PANEL, ScoreRing, StatusDot, type Tone } from "@/components/app/ui";
import { formatDate } from "@/components/site/readout";
import { PAUSED_SITE_LABEL } from "@/lib/billing/plans";
import type { SiteCard as SiteCardData } from "@/lib/dashboard/sites";

function ScoreBlock({ card }: { card: SiteCardData }) {
  if (!card.score) {
    return (
      <div className="flex items-center gap-4">
        <ScoreRing value={null} size={56} />
        <p className="text-sm text-fog-400">Not scored yet</p>
      </div>
    );
  }
  const { value, partial, source, at } = card.score;
  if (value === null) {
    return (
      <div className="flex items-center gap-4">
        <ScoreRing value={null} size={56} />
        <div className="min-w-0 text-sm">
          <p className="font-medium text-fog-100">{source === "audit" ? "No score" : "No score today"}</p>
          <p className="text-fog-400">{card.scoreReason ?? "Not measured"}</p>
        </div>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-4">
      <ScoreRing value={value} size={56} />
      <div className="min-w-0 text-sm">
        <p className="text-fog-200">
          out of 100{partial ? <span className="text-fog-400"> (partial)</span> : null}
        </p>
        <p className="text-fog-400">
          {source === "daily" ? "Daily check" : "Audit"}, {formatDate(at)}
        </p>
      </div>
    </div>
  );
}

function dailyLabel(daily: SiteCardData["daily"]): string {
  if (!daily.enabled) return "Daily checks off";
  const when = daily.lastRunAt ? ` (${formatDate(daily.lastRunAt)})` : "";
  if (!daily.lastRunStatus) return "Daily checks on, no run yet";
  return `Daily checks on, last run ${daily.lastRunStatus}${when}`;
}

function dailyTone(daily: SiteCardData["daily"]): Tone {
  if (!daily.enabled) return "neutral";
  if (daily.missed || daily.lastRunStatus === "failed") return "danger";
  if (daily.lastRunStatus === "succeeded") return "success";
  return "info";
}

/** One site on the dashboard. The domain link stretches over the card, so the whole card opens the site. */
export function SiteCard({ card }: { card: SiteCardData }) {
  return (
    <li className={cn(PANEL, "group relative flex flex-col transition-colors duration-150 hover:border-ink-500")}>
      <div className="flex items-start justify-between gap-3 px-5 pt-5">
        <h2 className="min-w-0 text-[15px] font-semibold tracking-[-0.01em]">
          <Link
            href={`/sites/${card.siteId}`}
            className="break-all outline-none after:absolute after:inset-0 after:rounded-2xl focus-visible:after:outline-2 focus-visible:after:outline-offset-2 focus-visible:after:outline-accent-500"
          >
            {card.domain}
          </Link>
        </h2>
        <ChevronRight aria-hidden className="mt-0.5 size-4 shrink-0 text-fog-500 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-fog-300" />
      </div>
      {card.paused ? (
        <div className="px-5 pt-2">
          <Badge tone="warning">{PAUSED_SITE_LABEL}</Badge>
        </div>
      ) : null}
      <div className="px-5 py-4">
        <ScoreBlock card={card} />
      </div>
      <ul className="mt-auto space-y-2 border-t border-ink-700/80 px-5 py-4 text-[13px] text-fog-300">
        <li className="flex items-center gap-2.5">
          <CalendarClock aria-hidden className="size-4 shrink-0 text-fog-500" />
          <span className="min-w-0 flex-1">{dailyLabel(card.daily)}</span>
          <StatusDot tone={dailyTone(card.daily)} />
        </li>
        {card.daily.missed ? (
          <li role="alert" className="flex items-center gap-2.5 font-medium text-rose-300">
            <AlertTriangle aria-hidden className="size-4 shrink-0" />
            Missed a scheduled daily run
          </li>
        ) : null}
        <li className="flex items-center gap-2.5">
          <Search aria-hidden className="size-4 shrink-0 text-fog-500" />
          <span className="min-w-0 flex-1">{card.gscConnected ? "Search Console connected" : "Search Console not connected"}</span>
          <StatusDot tone={card.gscConnected ? "success" : "neutral"} />
        </li>
      </ul>
      {card.toReview > 0 ? (
        <div className="border-t border-ink-700/80 px-5 py-3">
          <Link
            href={`/sites/${card.siteId}/queue`}
            className="relative z-10 inline-flex items-center gap-1.5 rounded-md text-[13px] font-medium text-accent-400 transition-colors duration-150 hover:text-accent-300"
          >
            {card.toReview} to review
          </Link>
        </div>
      ) : null}
      {card.articlesWaiting > 0 ? (
        <div className="border-t border-ink-700/80 px-5 py-3">
          <Link
            href={`/sites/${card.siteId}/articles`}
            className="relative z-10 inline-flex items-center gap-1.5 rounded-md text-[13px] font-medium text-accent-400 transition-colors duration-150 hover:text-accent-300"
          >
            {card.articlesWaiting} {card.articlesWaiting === 1 ? "article" : "articles"} to review
          </Link>
        </div>
      ) : null}
    </li>
  );
}
