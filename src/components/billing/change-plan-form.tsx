import { changePlan } from "@/app/billing/actions";
import { EXTRA_SITE_CENTS, PLANS, type Interval, type PlanId } from "@/lib/billing/plans";

const PLAN_ORDER: PlanId[] = ["starter", "pro", "agency"];

const dollars = (cents: number) => `$${(cents / 100).toLocaleString("en-US")}`;

function planDetail(plan: PlanId): string {
  const p = PLANS[plan];
  const prices = `${dollars(p.monthlyCents)}/mo or ${dollars(p.annualCents)}/yr`;
  if (plan === "agency") return `${prices}. ${p.includedSites} sites included, then ${dollars(EXTRA_SITE_CENTS.month)}/mo (${dollars(EXTRA_SITE_CENTS.year)}/yr) per site.`;
  return `${prices}. ${p.includedSites} ${p.includedSites === 1 ? "site" : "sites"}.`;
}

/**
 * "Change plan" on /dashboard/billing: a plain server-action form (works without JS). The current
 * plan and interval are preselected and marked. Plan changes happen here, not in the Stripe Portal.
 * `founding`: the subscription has the Founding Agency discount, which a monthly plan ends.
 */
export function ChangePlanForm({ plan, interval, founding = false }: { plan: PlanId; interval: Interval; founding?: boolean }) {
  return (
    <form action={changePlan} className="mt-8 border-t border-ink-700/80 pt-6">
      <h2 className="text-[15px] font-semibold tracking-[-0.01em]">Change plan</h2>
      <fieldset className="mt-3 space-y-2">
        <legend className="sr-only">Plan</legend>
        {PLAN_ORDER.map((id) => (
          <label key={id} className="flex cursor-pointer items-start gap-3 rounded-xl border border-ink-600 px-4 py-3 text-sm transition-colors duration-150 hover:border-ink-500 has-[:checked]:border-accent-500/50 has-[:checked]:bg-accent-500/[0.05]">
            <input type="radio" name="plan" value={id} defaultChecked={id === plan} className="mt-1 accent-[var(--color-accent-500)]" />
            <span>
              <span className="font-medium text-fog-100">{PLANS[id].name}</span>
              {id === plan ? <span className="ml-2 text-fog-400">Current</span> : null}
              <span className="block text-fog-400">{planDetail(id)}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <fieldset className="mt-4 flex gap-6 text-sm">
        <legend className="sr-only">Billing period</legend>
        {(["month", "year"] as const).map((id) => (
          <label key={id} className="flex items-center gap-2">
            <input type="radio" name="interval" value={id} defaultChecked={id === interval} />
            {id === "month" ? "Monthly" : "Annual"}
            {id === interval ? <span className="text-fog-400">(current)</span> : null}
          </label>
        ))}
      </fieldset>
      <p className="mt-4 text-sm text-fog-400">
        Upgrades are charged now, prorated. Downgrades become credit on your next invoice. Sites over the new plan&apos;s limit are paused, not deleted. Moving to Agency resumes paused sites, and each site past {PLANS.agency.includedSites} is charged now, prorated.
      </p>
      {founding ? <p className="mt-2 text-sm font-medium">Switching to monthly ends your Founding 30% discount.</p> : null}
      <button type="submit" className="mt-4 inline-flex h-10 items-center rounded-full border border-ink-600 px-5 text-sm font-semibold text-fog-100 transition-colors duration-150 hover:border-ink-500 hover:bg-ink-800">
        Change plan
      </button>
    </form>
  );
}
