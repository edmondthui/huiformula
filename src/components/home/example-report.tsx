import { ShieldCheck } from "lucide-react";

const ROWS: { name: string; value: number | null; bar: string }[] = [
  { name: "Technical", value: 84, bar: "bg-accent-400" },
  { name: "On-page", value: 71, bar: "bg-accent-500" },
  { name: "Content", value: 66, bar: "bg-cyan-glow" },
  { name: "Speed", value: null, bar: "" },
];

const TODAY = [
  { title: "Missing meta descriptions", meta: "12 pages · fix ready" },
  { title: "Product schema added", meta: "Approved by you" },
  { title: "New article drafted", meta: "Waiting for your OK" },
];

/**
 * A static sample of the real report UI, framed like the hero product mock in design.md §4.1.
 * Labelled as an example; the numbers are not a customer's.
 */
export function ExampleReport() {
  return (
    <div className="relative mx-auto w-full max-w-md lg:max-w-none">
      <div className="relative mx-auto flex w-full max-w-[24rem] justify-center">
        <div aria-hidden className="absolute inset-6 -z-10 rounded-[3rem] bg-gradient-to-br from-accent-500/30 via-cyan-glow/10 to-transparent blur-3xl" />
        <span className="glass-strong absolute -top-3 left-1/2 z-10 -translate-x-1/2 rounded-full px-3 py-1 text-[10px] font-medium uppercase tracking-[0.14em] text-fog-300">
          Example
        </span>
        <figure className="card-hairline glass-strong relative w-full overflow-hidden rounded-[2rem] p-5 shadow-[0_40px_80px_-32px_rgba(0,0,0,0.9)]">
          <figcaption className="sr-only">Example report</figcaption>
          <div className="flex items-center justify-between">
            <div>
              <p className="text-[10px] text-fog-500">Your site</p>
              <p className="text-[15px] font-bold text-fog-100">yourwebsite.com</p>
            </div>
            <span className="rounded-full border border-amber-400/25 bg-amber-400/10 px-2.5 py-0.5 text-[10px] font-semibold text-amber-300">Partial</span>
          </div>

          <div className="mt-4 overflow-hidden rounded-2xl bg-gradient-to-br from-accent-500 to-accent-600 p-4 text-ink-950">
            <p className="text-[9px] font-bold uppercase tracking-wider opacity-70">Overall SEO score</p>
            <p className="mt-1 text-[34px] font-bold leading-none tracking-tight">
              69<span className="text-base font-semibold opacity-70">/100</span>
              <span className="sr-only"> Overall score 69 out of 100.</span>
            </p>
            <p className="mt-1.5 text-[10px] font-semibold opacity-80">From one free audit</p>
          </div>

          <ul className="mt-4 space-y-2.5">
            {ROWS.map((r) => (
              <li key={r.name} className="flex items-center gap-3">
                <span className="w-16 shrink-0 text-[11px] font-medium text-fog-400">{r.name}</span>
                {r.value === null ? (
                  <span className="flex-1 text-[11px] italic text-fog-500">Not measured</span>
                ) : (
                  <>
                    <span aria-hidden className="h-1.5 flex-1 overflow-hidden rounded-full bg-white/8">
                      <span className={`block h-full rounded-full ${r.bar}`} style={{ width: `${r.value}%` }} />
                    </span>
                    <span className="w-6 text-right text-[11px] font-semibold tabular-nums text-fog-100">{r.value}</span>
                  </>
                )}
              </li>
            ))}
          </ul>

          <p className="mt-5 text-[9px] font-bold uppercase tracking-wider text-fog-500">Today</p>
          <ul className="mt-2 space-y-1.5">
            {TODAY.map((t) => (
              <li key={t.title} className="flex items-center gap-2.5 rounded-xl bg-white/[0.05] px-2.5 py-2">
                <span aria-hidden className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-accent-500/15 text-accent-400">
                  <ShieldCheck className="size-3.5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[11px] font-semibold text-fog-100">{t.title}</span>
                  <span className="block text-[9px] text-fog-500">{t.meta}</span>
                </span>
              </li>
            ))}
          </ul>
        </figure>
      </div>
      <div className="glass absolute -right-6 bottom-8 hidden rounded-2xl px-4 py-3 text-right lg:block xl:-right-10">
        <p className="text-base font-bold text-accent-400">You approve</p>
        <p className="text-[10px] text-fog-500">every change before it goes live</p>
      </div>
    </div>
  );
}
