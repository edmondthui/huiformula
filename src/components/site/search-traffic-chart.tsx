"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { PANEL, SELECT } from "@/components/app/ui";
import type { SearchTraffic } from "@/lib/dashboard/search-traffic";
import { cn } from "@/lib/utils";

type Metric = "impressions" | "clicks";
const METRICS: { key: Metric; label: string }[] = [
  { key: "impressions", label: "Impressions" },
  { key: "clicks", label: "Clicks" },
];
export const WINDOWS = [
  { days: 7, label: "Last 7 days" },
  { days: 30, label: "Last 30 days" },
  { days: 90, label: "Last 3 months" },
  { days: 180, label: "Last 6 months" },
  { days: 365, label: "Last 12 months" },
] as const;

const BEFORE = "var(--color-fog-400)";
const WITH_HUI = "var(--color-accent-500)";
const PANEL_H = 132;
const PAD = { top: 10, bottom: 6, left: 44, right: 8 };

const fullNumber = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const shortDate = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

export interface WindowDay {
  date: string;
  clicks: number | null;
  impressions: number | null;
}

/** The `days` calendar days ending on the newest stored day; a day Search Console has no row for is null (a gap). */
export function windowDays(points: SearchTraffic["points"], days: number): WindowDay[] {
  if (points.length === 0) return [];
  const end = points[points.length - 1].date;
  const byDate = new Map(points.map((p) => [p.date, p]));
  return Array.from({ length: days }, (_, i) => {
    const date = addDays(end, i - days + 1);
    const p = byDate.get(date);
    return { date, clicks: p?.clicks ?? null, impressions: p?.impressions ?? null };
  });
}

/** A round axis top at or above `max`: 1, 2 or 5 times a power of ten. */
export function niceMax(max: number): number {
  if (max <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(max));
  for (const m of [1, 2, 5, 10]) if (m * pow >= max) return m * pow;
  return 10 * pow;
}

/** Unbroken runs of measured days, split where HUI turned on; the "with HUI" run starts at the last day before it so the line stays joined. */
function segments(days: WindowDay[], metric: Metric, huiSince: string | null) {
  const out: { withHui: boolean; idx: number[] }[] = [];
  let cur: { withHui: boolean; idx: number[] } | null = null;
  days.forEach((d, i) => {
    if (d[metric] === null) {
      cur = null;
      return;
    }
    const withHui = huiSince !== null && d.date >= huiSince;
    if (cur && cur.withHui !== withHui) {
      const last = cur.idx[cur.idx.length - 1];
      cur = { withHui, idx: [last] };
      out.push(cur);
    } else if (!cur) {
      cur = { withHui, idx: [] };
      out.push(cur);
    }
    cur.idx.push(i);
  });
  return out;
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

function MetricPanel({
  metric,
  label,
  days,
  huiSince,
  width,
  hover,
  setHover,
}: {
  metric: Metric;
  label: string;
  days: WindowDay[];
  huiSince: string | null;
  width: number;
  hover: number | null;
  setHover: (i: number | null) => void;
}) {
  const n = days.length;
  const values = days.map((d) => d[metric]).filter((v): v is number => v !== null);
  const top = niceMax(Math.max(0, ...values));
  const plotW = Math.max(1, width - PAD.left - PAD.right);
  const plotH = PANEL_H - PAD.top - PAD.bottom;
  const x = (i: number) => PAD.left + (n === 1 ? plotW / 2 : (i * plotW) / (n - 1));
  const y = (v: number) => PAD.top + plotH - (v / top) * plotH;
  const huiIdx = huiSince ? days.findIndex((d) => d.date >= huiSince) : -1;
  const showMarker = huiIdx > 0;

  const indexAt = (clientX: number, rect: DOMRect) => {
    const rel = (clientX - rect.left - PAD.left) / plotW;
    return Math.min(n - 1, Math.max(0, Math.round(rel * (n - 1))));
  };

  return (
    <div>
      <p className="text-xs font-medium text-fog-300">{label}</p>
      <svg
        width={width}
        height={PANEL_H}
        className="mt-1 block touch-none select-none overflow-visible"
        role="img"
        aria-label={`${label} per day, ${shortDate(days[0].date)} to ${shortDate(days[n - 1].date)}`}
        onPointerMove={(e) => setHover(indexAt(e.clientX, e.currentTarget.getBoundingClientRect()))}
        onPointerLeave={() => setHover(null)}
      >
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line x1={PAD.left} x2={width - PAD.right} y1={y(top * f)} y2={y(top * f)} stroke="var(--color-ink-700)" strokeWidth={1} />
            <text x={PAD.left - 8} y={y(top * f)} dy="0.32em" textAnchor="end" className="fill-fog-500 text-[11px] tabular-nums">
              {compact.format(top * f)}
            </text>
          </g>
        ))}
        {showMarker ? (
          <line x1={x(huiIdx)} x2={x(huiIdx)} y1={PAD.top} y2={PAD.top + plotH} stroke={WITH_HUI} strokeOpacity={0.5} strokeWidth={1} strokeDasharray="3 3" />
        ) : null}
        {segments(days, metric, huiSince).map((seg) =>
          seg.idx.length > 1 ? (
            <polyline
              key={`${seg.withHui}-${seg.idx[0]}`}
              fill="none"
              stroke={seg.withHui ? WITH_HUI : BEFORE}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
              points={seg.idx.map((i) => `${x(i)},${y(days[i][metric] as number)}`).join(" ")}
            />
          ) : (
            <circle key={`${seg.withHui}-${seg.idx[0]}`} cx={x(seg.idx[0])} cy={y(days[seg.idx[0]][metric] as number)} r={2.5} fill={seg.withHui ? WITH_HUI : BEFORE} />
          ),
        )}
        {hover !== null ? (
          <g pointerEvents="none">
            <line x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={PAD.top + plotH} stroke="var(--color-fog-500)" strokeWidth={1} />
            {days[hover][metric] !== null ? (
              <circle
                cx={x(hover)}
                cy={y(days[hover][metric] as number)}
                r={4}
                fill={huiSince !== null && days[hover].date >= huiSince ? WITH_HUI : BEFORE}
                stroke="var(--color-ink-900)"
                strokeWidth={2}
              />
            ) : null}
          </g>
        ) : null}
        {/* Hit target: the whole plot, wider than the line. */}
        <rect x={PAD.left} y={0} width={plotW} height={PANEL_H} fill="transparent" />
      </svg>
    </div>
  );
}

/** Search Console clicks and impressions per day; the line turns brand green from the day HUI started on the site. */
export function SearchTrafficChart({ traffic }: { traffic: SearchTraffic }) {
  const [windowSize, setWindowSize] = useState<number>(30);
  const [shown, setShown] = useState<Record<Metric, boolean>>({ impressions: true, clicks: true });
  const [hover, setHover] = useState<number | null>(null);
  const [plotRef, width] = useWidth<HTMLDivElement>();
  const days = useMemo(() => windowDays(traffic.points, windowSize), [traffic.points, windowSize]);
  const totals = useMemo(
    () => ({
      impressions: days.reduce((s, d) => s + (d.impressions ?? 0), 0),
      clicks: days.reduce((s, d) => s + (d.clicks ?? 0), 0),
    }),
    [days],
  );
  const { huiSince } = traffic;
  const visible = METRICS.filter((m) => shown[m.key]);
  const hovered = hover !== null ? days[hover] : null;

  return (
    <section aria-labelledby="search-traffic" className={cn(PANEL, "px-5 py-4")}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="search-traffic" className="text-sm font-semibold text-fog-100">
          Google Search
        </h2>
        <label className="flex items-center gap-2 text-xs text-fog-400">
          <span className="sr-only">Time range</span>
          <select
            className={cn(SELECT, "h-8 text-xs")}
            value={windowSize}
            onChange={(e) => {
              setHover(null);
              setWindowSize(Number(e.target.value));
            }}
          >
            {WINDOWS.map((w) => (
              <option key={w.days} value={w.days}>
                {w.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {METRICS.map((m) => (
          <button
            key={m.key}
            type="button"
            aria-pressed={shown[m.key]}
            onClick={() => setShown((s) => ({ ...s, [m.key]: !s[m.key] }))}
            className={cn(
              "flex flex-col items-start rounded-xl border px-3 py-2 text-left transition-colors duration-150",
              shown[m.key] ? "border-ink-500 bg-ink-800/70" : "border-ink-700 opacity-60 hover:opacity-90",
            )}
          >
            <span className="flex items-center gap-1.5 text-xs text-fog-400">
              <span aria-hidden className={cn("size-2.5 rounded-sm border", shown[m.key] ? "border-accent-500 bg-accent-500" : "border-fog-500")} />
              {m.label}
            </span>
            <span className="text-lg font-semibold tabular-nums text-fog-100">{fullNumber.format(totals[m.key])}</span>
          </button>
        ))}
        <p className="ml-auto flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fog-400">
          <span className="flex items-center gap-1.5">
            <span aria-hidden className="h-0.5 w-4 rounded-full" style={{ background: BEFORE }} />
            Before HUI
          </span>
          <span className="flex items-center gap-1.5">
            <span aria-hidden className="h-0.5 w-4 rounded-full" style={{ background: WITH_HUI }} />
            {huiSince ? `With HUI, since ${shortDate(huiSince)}` : "With HUI"}
          </span>
        </p>
      </div>

      <div ref={plotRef} className="relative mt-4">
        {visible.length === 0 ? (
          <p className="py-10 text-center text-sm text-fog-400">Turn on Impressions or Clicks to see the chart.</p>
        ) : width > 0 && days.length > 0 ? (
          <div className="space-y-3">
            {visible.map((m) => (
              <MetricPanel key={m.key} metric={m.key} label={m.label} days={days} huiSince={huiSince} width={width} hover={hover} setHover={setHover} />
            ))}
            <div className="flex justify-between text-[11px] tabular-nums text-fog-500" style={{ paddingLeft: PAD.left, paddingRight: PAD.right }}>
              <span>{shortDate(days[0].date)}</span>
              <span>{shortDate(days[days.length - 1].date)}</span>
            </div>
          </div>
        ) : (
          <div style={{ height: visible.length * (PANEL_H + 20) }} />
        )}
        {hovered && visible.length > 0 && width > 0 ? (
          <div
            role="status"
            className="pointer-events-none absolute top-0 z-10 min-w-36 rounded-lg border border-ink-600 bg-ink-850 px-3 py-2 text-xs shadow-lg"
            style={
              (hover as number) > days.length / 2
                ? { right: width - (PAD.left + ((hover as number) * (width - PAD.left - PAD.right)) / Math.max(1, days.length - 1)) + 12 }
                : { left: PAD.left + ((hover as number) * (width - PAD.left - PAD.right)) / Math.max(1, days.length - 1) + 12 }
            }
          >
            <p className="font-medium text-fog-100">{shortDate(hovered.date)}</p>
            {visible.map((m) => (
              <p key={m.key} className="mt-0.5 flex justify-between gap-4 text-fog-300">
                <span>{m.label}</span>
                <span className="tabular-nums text-fog-100">{hovered[m.key] === null ? "No data" : fullNumber.format(hovered[m.key] as number)}</span>
              </p>
            ))}
          </div>
        ) : null}
      </div>

      {huiSince === null ? (
        <p className="mt-3 text-xs text-fog-500">The line turns green from HUI&apos;s first daily check on this site.</p>
      ) : null}
      <p className="mt-1 text-xs text-fog-500">Search Console reports with a delay of about two days.</p>

      <details className="mt-3 text-xs text-fog-400">
        <summary className="cursor-pointer rounded-md hover:text-fog-200">Show as table</summary>
        <div className="mt-2 max-h-64 overflow-auto">
          <table className="w-full text-left tabular-nums">
            <thead className="text-fog-500">
              <tr>
                <th scope="col" className="py-1 font-medium">Date</th>
                <th scope="col" className="py-1 text-right font-medium">Impressions</th>
                <th scope="col" className="py-1 text-right font-medium">Clicks</th>
              </tr>
            </thead>
            <tbody className="text-fog-300">
              {[...days].reverse().map((d) => (
                <tr key={d.date}>
                  <td className="py-0.5">{shortDate(d.date)}{huiSince !== null && d.date === huiSince ? " (HUI on)" : ""}</td>
                  <td className="py-0.5 text-right">{d.impressions === null ? "No data" : fullNumber.format(d.impressions)}</td>
                  <td className="py-0.5 text-right">{d.clicks === null ? "No data" : fullNumber.format(d.clicks)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}
