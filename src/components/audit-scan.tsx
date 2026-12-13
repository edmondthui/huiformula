"use client";

import { Lock } from "lucide-react";
import { type CSSProperties, useEffect, useState, useSyncExternalStore } from "react";

/** One scan pass, in seconds. Chips appear as the beam reaches their row, so their delays derive from this. */
const SCAN_SECONDS = 4.2;

/** What HUI looks at, pinned to the part of the page sketch it belongs to (top = % down the sketch). */
const CHIPS = [
  { top: 6, label: "Title and meta description" },
  { top: 28, label: "Headings" },
  { top: 50, label: "Structured data" },
  { top: 70, label: "Internal links" },
  { top: 88, label: "Speed" },
];

/** Outline a sketch row as the beam reaches it, like an object-detection box. */
function detect(topPercent: number): { className: string; style: CSSProperties } {
  return {
    className:
      "rounded-md outline outline-1 outline-offset-4 outline-transparent animate-[hui-detect_var(--scan)_ease-out_infinite_both] motion-reduce:animate-none",
    style: { "--scan": `${SCAN_SECONDS}s`, animationDelay: `${((topPercent / 100) * SCAN_SECONDS).toFixed(2)}s` } as CSSProperties,
  };
}

function planFor(domain: string): string[] {
  return [
    `Finding ${domain}`,
    "Reading robots.txt and the sitemap",
    "Fetching your homepage",
    "Following internal links",
    "Reading titles, descriptions and headings",
    "Looking for structured data",
    "AI reads sample pages for quality",
    "Checking whether AI answers can quote you",
    "Weighing it all into one score",
  ];
}

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

function subscribeReducedMotion(onChange: () => void): () => void {
  const mq = window.matchMedia(REDUCED_MOTION);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(
    subscribeReducedMotion,
    () => window.matchMedia(REDUCED_MOTION).matches,
    () => false,
  );
}

/**
 * Decorative "HUI is reading your site" visual: a sketch of the site in a browser frame with a scan beam,
 * labels for what gets checked, and the audit plan stepping through below. It shows what an audit does,
 * not live results, so it is hidden from assistive tech; the caller owns the real status text.
 */
export function AuditScan({ domain, showPlan = true }: { domain: string; showPlan?: boolean }) {
  const plan = planFor(domain);
  const reduced = usePrefersReducedMotion();
  const [step, setStep] = useState(0);

  useEffect(() => {
    if (reduced || !showPlan) return;
    const id = setInterval(() => setStep((s) => (s + 1) % plan.length), 2100);
    return () => clearInterval(id);
  }, [reduced, showPlan, plan.length]);

  const visible = [-2, -1, 0].map((offset) => (step + offset + plan.length) % plan.length);

  return (
    <div aria-hidden className="select-none">
      <div className="overflow-hidden rounded-2xl border bg-card shadow-[0_1px_2px_oklch(0.2_0.05_270/0.06),0_12px_32px_-12px_oklch(0.2_0.05_270/0.18)]">
        {/* Browser chrome */}
        <div className="flex items-center gap-3 border-b bg-muted/60 px-4 py-2.5">
          <div className="flex gap-1.5">
            <span className="size-2.5 rounded-full bg-border" />
            <span className="size-2.5 rounded-full bg-border" />
            <span className="size-2.5 rounded-full bg-border" />
          </div>
          <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md border bg-card px-2.5 py-1 font-mono text-xs text-muted-foreground">
            <Lock className="size-3 shrink-0" />
            <span className="truncate">{domain}</span>
            <span className="h-3.5 w-px shrink-0 animate-[hui-caret_1s_steps(1)_infinite] bg-foreground/60 motion-reduce:animate-none" />
          </div>
        </div>

        {/* Page sketch + scanner */}
        <div className="relative h-72 px-5 py-5 sm:h-80">
          <div className="flex h-full flex-col gap-4 pr-36 sm:pr-44">
            <div className={`flex items-center justify-between ${detect(6).className}`} style={detect(6).style}>
              <div className="h-3 w-16 rounded bg-muted" />
              <div className="flex gap-2">
                <div className="h-2 w-8 rounded bg-muted" />
                <div className="h-2 w-8 rounded bg-muted" />
                <div className="h-2 w-8 rounded bg-muted" />
              </div>
            </div>
            <div className={`space-y-2 pt-2 ${detect(28).className}`} style={detect(28).style}>
              <div className="h-4 w-4/5 rounded bg-muted" />
              <div className="h-4 w-3/5 rounded bg-muted" />
            </div>
            <div className={`grid grid-cols-3 gap-2 ${detect(50).className}`} style={detect(50).style}>
              <div className="h-14 rounded-md bg-muted" />
              <div className="h-14 rounded-md bg-muted" />
              <div className="h-14 rounded-md bg-muted" />
            </div>
            <div className={`space-y-1.5 ${detect(70).className}`} style={detect(70).style}>
              <div className="h-2 w-full rounded bg-muted" />
              <div className="h-2 w-11/12 rounded bg-muted" />
              <div className="h-2 w-4/6 rounded bg-muted" />
            </div>
            <div className={`mt-auto h-6 w-full bg-muted ${detect(88).className}`} style={detect(88).style} />
          </div>

          {/* Scan beam: a crisp line with a faint wake above it */}
          <div
            className="pointer-events-none absolute inset-x-0 top-0 animate-[hui-scan_var(--scan)_linear_infinite] motion-reduce:hidden"
            style={{ "--scan": `${SCAN_SECONDS}s` } as CSSProperties}
          >
            <div className="-translate-y-full">
              <div className="h-12 bg-cta/[0.06]" />
              <div className="h-px bg-cta" />
            </div>
          </div>

          {/* What gets checked, revealed as the beam passes */}
          {CHIPS.map((chip) => (
            <div
              key={chip.label}
              className="absolute right-4 flex items-center gap-2 opacity-0 animate-[hui-chip_var(--scan)_ease-out_infinite_both] motion-reduce:animate-none motion-reduce:opacity-100"
              style={
                {
                  top: `calc(${chip.top}% - 10px)`,
                  "--scan": `${SCAN_SECONDS}s`,
                  animationDelay: `${((chip.top / 100) * SCAN_SECONDS).toFixed(2)}s`,
                } as CSSProperties
              }
            >
              <span className="h-px w-5 bg-cta/50" />
              <span className="rounded-full border border-cta/30 bg-card px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap text-foreground shadow-sm">
                {chip.label}
              </span>
            </div>
          ))}
        </div>
      </div>

      {/* The audit plan, stepping through. Off where real live progress is shown instead. */}
      {showPlan ? (
      <div className="mt-6">
        <p className="font-mono text-[11px] tracking-wider text-muted-foreground uppercase">Audit plan</p>
        <ol className="mt-3 space-y-2">
          {(reduced ? plan.slice(0, 3) : visible.map((i) => plan[i])).map((line, row) => {
            const current = !reduced && row === 2;
            return (
              <li
                key={reduced ? line : `${step}-${row}`}
                className={`flex items-center gap-3 text-sm transition-opacity duration-300 ${
                  current ? "animate-in fade-in slide-in-from-bottom-1 font-medium text-foreground" : "text-muted-foreground"
                } ${row === 0 && !reduced ? "opacity-50" : ""}`}
              >
                <span className="relative flex size-2 shrink-0">
                  {current ? (
                    <span className="absolute inline-flex size-full animate-ping rounded-full bg-cta/60 motion-reduce:animate-none" />
                  ) : null}
                  <span className={`relative inline-flex size-2 rounded-full ${current ? "bg-cta" : "bg-border"}`} />
                </span>
                {line}
              </li>
            );
          })}
        </ol>
      </div>
      ) : null}
    </div>
  );
}

/** Best-effort hostname for display; falls back to what the visitor typed. */
export function displayDomain(url: string): string {
  try {
    return new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}
