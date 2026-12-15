"use client";

import { cn } from "cn";
import { Check } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";
import { startCheckout } from "@/app/billing/actions";
import { WaitlistForm } from "@/components/waitlist-form";
import { usd } from "@/lib/billing/format";
import { DONE_FOR_YOU_FROM_CENTS, EXTRA_SITE_CENTS, type Interval, PLANS, type PlanId } from "@/lib/billing/plans";

const ORDER: PlanId[] = ["starter", "pro", "agency"];
const INTERVALS = ["year", "month"] as const;
/** Done-for-you is sold by call, so its article count is not in PLANS. */
const DONE_FOR_YOU_ARTICLES_PER_SITE = 8;
/** Shown once under the grid instead of repeated in every card: cards list only what differs. */
const SHARED = ["Daily checks", "Review queue", "One-click WordPress fixes", "Search Console"];

function price(plan: PlanId, interval: Interval): { amount: string; unit: string } {
  return interval === "month" ? { amount: usd(PLANS[plan].monthlyCents), unit: "/mo" } : { amount: usd(PLANS[plan].annualCents), unit: "/yr" };
}

/** Under each Choose button: the plan renews until cancelled, at the card's price. */
function renewalLine(plan: PlanId, interval: Interval): string {
  const { amount } = price(plan, interval);
  const extra = PLANS[plan].unlimitedSites ? " plus any extra sites" : "";
  return `Renews automatically every ${interval} at ${amount}${extra} until you cancel. Cancel anytime in Billing.`;
}

function sitesLine(plan: PlanId): string {
  const p = PLANS[plan];
  return p.unlimitedSites ? `${p.includedSites} sites included` : `${p.includedSites} ${p.includedSites === 1 ? "site" : "sites"}`;
}

/** The big number on each card. One `<p>` so its text reads as one price, e.g. "$1,290/yr". */
function Price({ amount, unit, prefix }: { amount: string; unit: string; prefix?: string }) {
  return (
    <p data-price className="mt-4 flex items-baseline gap-1 short:mt-3 tiny:mt-2">
      {prefix ? <><span className="text-sm text-fog-400">{prefix}</span>{" "}</> : null}
      <span className="text-[2.5rem] font-bold leading-none tracking-[-0.04em] text-fog-100 tabular-nums short:text-4xl tiny:text-3xl">{amount}</span>
      <span className="text-sm font-medium text-fog-400">{unit}</span>
    </p>
  );
}

/**
 * Plans, billing toggle and checkout. `header` sits on the toggle's row (the toggle drives the prices,
 * so it stays in this client component); `notice` sits between that row and the cards.
 * `checkoutOpen` is false until Stripe is configured: prices still show, and one waitlist form replaces the Choose buttons.
 */
export function PlanGrid({ checkoutOpen, header, notice }: { checkoutOpen: boolean; header?: ReactNode; notice?: ReactNode }) {
  const [interval, setInterval] = useState<Interval>("year");
  const radios = useRef<Record<Interval, HTMLButtonElement | null>>({ year: null, month: null });

  // WAI-ARIA radio group: arrows move the selection and focus (wrapping); only the selected radio is a Tab stop.
  function onRadioKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = INTERVALS[(INTERVALS.indexOf(interval) + step + INTERVALS.length) % INTERVALS.length];
    setInterval(next);
    radios.current[next]?.focus();
  }

  return (
    <div>
      <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between short:gap-4 squat:gap-4">
        {header}
        <div className="flex flex-col items-start gap-2 lg:items-end">
          <div role="radiogroup" aria-label="Billing interval" className="card-hairline glass flex w-fit shrink-0 rounded-full p-1">
            {INTERVALS.map((v) => (
              <button
                key={v}
                ref={(el) => {
                  radios.current[v] = el;
                }}
                type="button"
                role="radio"
                aria-checked={interval === v}
                tabIndex={interval === v ? 0 : -1}
                onKeyDown={onRadioKeyDown}
                onClick={() => setInterval(v)}
                className={cn(
                  "rounded-full px-5 py-2 text-sm font-semibold outline-none transition-colors duration-200 focus-visible:ring-3 focus-visible:ring-ring/50",
                  interval === v ? "bg-accent-500 text-ink-950" : "text-fog-400 hover:text-fog-100",
                )}
              >
                {v === "year" ? "Annual" : "Monthly"}
              </button>
            ))}
          </div>
          <p className="px-1 text-xs text-fog-500">{interval === "year" ? "Annual billing: 2 months free" : "Billed monthly, cancel any time"}</p>
        </div>
      </div>

      {notice}

      <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4 short:mt-6 tiny:mt-4 squat:mt-5">
        {ORDER.map((id) => {
          const p = PLANS[id];
          const agency = id === "agency";
          return (
            <article
              key={id}
              className={cn(
                "card-hairline glass flex flex-col rounded-3xl p-6 short:p-5 tiny:p-4",
                agency && "bg-accent-500/[0.04] ring-1 ring-accent-500/50",
              )}
            >
              <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
                <h3 className="text-xl font-semibold text-fog-100">{p.name}</h3>
                {agency ? (
                  <span className="rounded-full border border-accent-500/30 bg-accent-500/10 px-2.5 py-0.5 text-[11px] font-medium text-accent-300">
                    Best value for agencies
                  </span>
                ) : null}
              </div>
              <Price {...price(id, interval)} />
              <ul className="mt-5 flex flex-1 flex-col gap-2 border-t border-ink-700/60 pt-4 text-sm text-fog-300 short:mt-4 short:pt-3 tiny:gap-1.5">
                <Feature>{sitesLine(id)}</Feature>
                <Feature>{p.articlesPerSite} articles/site/month</Feature>
                {agency ? <Feature>{`+${usd(EXTRA_SITE_CENTS.month)}/site/mo after ${p.includedSites} sites`}</Feature> : null}
              </ul>
              {agency && interval === "year" ? (
                <div className="mt-3">
                  <p className="text-sm font-medium text-accent-300">Founding Agency: 30% off for life (first 50)</p>
                  <p className="mt-1 text-xs text-fog-400">For life means for as long as the subscription stays active, without cancelling or lapsing.</p>
                </div>
              ) : null}
              {checkoutOpen ? (
                <form action={startCheckout} className="mt-6 short:mt-4">
                  <input type="hidden" name="plan" value={id} />
                  <input type="hidden" name="interval" value={interval} />
                  <button
                    type="submit"
                    className={cn(
                      "h-10 w-full rounded-full px-5 text-sm font-semibold outline-none transition-colors duration-200 focus-visible:ring-3 focus-visible:ring-ring/50",
                      agency
                        ? "bg-accent-500 text-ink-950 shadow-[0_8px_32px_-8px_rgba(155,253,92,0.6)] hover:bg-accent-400"
                        : "border border-accent-500/30 bg-accent-500/[0.07] text-accent-300 hover:text-accent-200",
                    )}
                  >
                    Choose {p.name}
                  </button>
                  <p className="mt-2 text-xs leading-relaxed text-fog-400">{renewalLine(id, interval)}</p>
                </form>
              ) : null}
            </article>
          );
        })}
        {/* A service, not a checkout: open outline instead of a glass card. */}
        <article className="flex flex-col rounded-3xl border border-dashed border-ink-500 p-6 short:p-5 tiny:p-4">
          <div className="flex min-h-7 items-center">
            <h3 className="text-xl font-semibold text-fog-100">Done-for-you</h3>
          </div>
          <Price prefix="from" amount={usd(DONE_FOR_YOU_FROM_CENTS)} unit="/site/mo" />
          <ul className="mt-5 flex flex-1 flex-col gap-2 border-t border-ink-700/60 pt-4 text-sm text-fog-300 short:mt-4 short:pt-3 tiny:gap-1.5">
            <Feature>{`${DONE_FOR_YOU_ARTICLES_PER_SITE} articles/site/month, human-reviewed`}</Feature>
            <Feature>We run HUI for you: fixes, articles and a monthly report</Feature>
          </ul>
          <a
            href="mailto:hello@huiformula.com?subject=Done-for-you"
            className="mt-6 flex h-10 w-full items-center justify-center rounded-full border border-ink-600 px-5 text-sm font-semibold text-fog-100 outline-none transition-colors duration-200 hover:border-accent-500/50 hover:text-accent-300 focus-visible:ring-3 focus-visible:ring-ring/50 short:mt-4"
          >
            Book a call
          </a>
        </article>
      </div>

      <div className="mt-5 flex flex-col gap-3 rounded-2xl border border-ink-700/60 px-5 py-4 text-sm sm:flex-row sm:items-center sm:gap-6 short:mt-4 short:py-3">
        <p className="shrink-0 font-semibold text-fog-100">Every plan includes</p>
        <ul className="flex flex-wrap gap-x-6 gap-y-2 text-fog-300">
          {SHARED.map((s) => (
            <Feature key={s}>{s}</Feature>
          ))}
        </ul>
      </div>

      {checkoutOpen ? null : (
        <div className="card-hairline glass mx-auto mt-8 max-w-2xl rounded-3xl p-6 sm:p-8">
          <p className="mb-4 text-sm text-fog-300">Paid plans open soon. Leave your email and we&apos;ll tell you the day they do.</p>
          <WaitlistForm />
        </div>
      )}
    </div>
  );
}

function Feature({ children }: { children: ReactNode }) {
  return (
    <li className="flex items-start gap-2">
      <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-accent-400" />
      <span>{children}</span>
    </li>
  );
}
