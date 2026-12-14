"use client";

import { cn } from "cn";
import { Check } from "lucide-react";
import { type KeyboardEvent, useRef, useState } from "react";
import { startCheckout } from "@/app/billing/actions";
import { WaitlistForm } from "@/components/waitlist-form";
import { usd } from "@/lib/billing/format";
import { DONE_FOR_YOU_FROM_CENTS, EXTRA_SITE_CENTS, type Interval, PLANS, type PlanId } from "@/lib/billing/plans";

const ORDER: PlanId[] = ["starter", "pro", "agency"];
const INTERVALS = ["year", "month"] as const;
/** Done-for-you is sold by call, so its article count is not in PLANS. */
const DONE_FOR_YOU_ARTICLES_PER_SITE = 8;
const SHARED = "Daily checks, review queue, one-click WordPress fixes, Search Console";

function priceLine(plan: PlanId, interval: Interval): string {
  return interval === "month" ? `${usd(PLANS[plan].monthlyCents)}/mo` : `${usd(PLANS[plan].annualCents)}/yr (2 months free)`;
}

function sitesLine(plan: PlanId): string {
  const p = PLANS[plan];
  return p.unlimitedSites ? `${p.includedSites} sites included` : `${p.includedSites} ${p.includedSites === 1 ? "site" : "sites"}`;
}

/** `checkoutOpen` is false until Stripe is configured: prices still show, and one waitlist form replaces the Choose buttons. */
export function PlanGrid({ checkoutOpen }: { checkoutOpen: boolean }) {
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
      <div role="radiogroup" aria-label="Billing interval" className="card-hairline glass mx-auto mt-10 flex w-fit rounded-full p-1">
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

      <div className="mt-8 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
        {ORDER.map((id) => {
          const p = PLANS[id];
          const agency = id === "agency";
          return (
            <article key={id} className={cn("card-hairline glass flex flex-col rounded-3xl p-6", agency && "ring-1 ring-accent-500/50")}>
              {agency ? <p className="mb-3 text-xs font-semibold uppercase tracking-[0.14em] text-accent-300">Best value for agencies</p> : null}
              <h3 className="text-xl font-semibold text-fog-100">{p.name}</h3>
              <p className="mt-3 text-lg font-semibold text-fog-100">{priceLine(id, interval)}</p>
              <ul className="mt-5 flex flex-1 flex-col gap-2.5 text-sm text-fog-400">
                <Feature>{sitesLine(id)}</Feature>
                <Feature>{p.articlesPerSite} articles/site/month</Feature>
                <Feature>{SHARED}</Feature>
              </ul>
              {agency ? (
                <div className="mt-4 flex flex-col gap-1 text-sm text-fog-300">
                  <p>{`+${usd(EXTRA_SITE_CENTS.month)}/site/mo after ${p.includedSites} sites`}</p>
                  {interval === "year" ? <p className="font-medium text-accent-300">Founding Agency: 30% off for life (first 50)</p> : null}
                </div>
              ) : null}
              {checkoutOpen ? (
                <form action={startCheckout} className="mt-6">
                  <input type="hidden" name="plan" value={id} />
                  <input type="hidden" name="interval" value={interval} />
                  <button type="submit" className="w-full rounded-full outline-none focus-visible:ring-3 focus-visible:ring-ring/50 bg-accent-500 px-5 py-2.5 text-sm font-semibold text-ink-950 transition-colors duration-200 hover:bg-accent-400">
                    Choose {p.name}
                  </button>
                </form>
              ) : null}
            </article>
          );
        })}
        <article className="card-hairline glass flex flex-col rounded-3xl p-6">
          <h3 className="text-xl font-semibold text-fog-100">Done-for-you</h3>
          <p className="mt-3 text-lg font-semibold text-fog-100">{`from ${usd(DONE_FOR_YOU_FROM_CENTS)}/site/mo`}</p>
          <ul className="mt-5 flex flex-1 flex-col gap-2.5 text-sm text-fog-400">
            <Feature>{`${DONE_FOR_YOU_ARTICLES_PER_SITE} articles/site/month, human-reviewed`}</Feature>
            <Feature>We run HUI for you: fixes, articles and a monthly report</Feature>
          </ul>
          <a
            href="mailto:hello@huiformula.com?subject=Done-for-you"
            className="mt-6 block w-full rounded-full outline-none focus-visible:ring-3 focus-visible:ring-ring/50 border border-ink-600 px-5 py-2.5 text-center text-sm font-semibold text-fog-100 transition-colors duration-200 hover:border-accent-500/50 hover:text-accent-300"
          >
            Book a call
          </a>
        </article>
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

function Feature({ children }: { children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-2">
      <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-accent-400" />
      <span>{children}</span>
    </li>
  );
}
