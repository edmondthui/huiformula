"use client";

import { useActionState, useState } from "react";
import { choosePlan, type ChoosePlanResult } from "@/app/billing/actions";
import { SELECT } from "@/components/app/ui";
import { SHOPIFY_NO_STORE_INSTALLED, SHOPIFY_TEST_CHARGE, shopifyBilledThrough, shopifyNewPlanAfterRemainder, shopifyWillBillThrough } from "@/components/site/shopify-plan";
import { usd } from "@/lib/billing/format";
import { DONE_FOR_YOU_FROM_CENTS, EXTRA_SITE_CENTS, PLANS, shopifyPlanLockedMessage, shopifyPlanMove, type Interval, type PickerPlan, type PlanId, type ShopifyPlanState } from "@/lib/billing/plans";

/**
 * A store's plan as `createShopifyCharge` compares a choice with it. `keptUntil`: when the paid time
 * left ends; `nextCharge`: when an undone downgrade is charged next (both as text); `test`: the active charge is a test charge.
 */
export type StoreChange = ShopifyPlanState & { keptUntil: string | null; nextCharge: string | null; test: boolean };

/**
 * A store the plan can be billed through. `needsReinstall`: HUI's token there is broken, so no charge
 * can be made until it is installed again. `change`: set for a development store on a test charge,
 * when the owner picks among several stores.
 */
export type PickerStore = { shopDomain: string; shopName: string | null; needsReinstall: boolean; change?: StoreChange };

/**
 * Everything the picker shows, worked out by its server parent (`PlanPickerContent`). Dates are
 * already text. No token, store id, subscription id or Shopify URL is ever part of these props.
 */
export type PlanPickerProps = {
  route: "stripe" | "shopify";
  plans: PickerPlan[];
  /** The account's plan now (on a waiting downgrade, the higher tier it keeps); null when it has none. */
  current: { plan: PlanId; interval: Interval | null } | null;
  /** Shopify route: the store that bills the plan when there is one, else the stores that could. */
  stores: PickerStore[];
  billingShopName: string | null;
  /** Agency through Shopify covers 10 sites: how many active sites would pause, and when the card plan that still covers them ends. */
  pauseWarning: { count: number; date: string | null } | null;
  preselect: { plan: PlanId; interval: Interval } | null;
  /** A downgrade waiting for the end of the cycle. */
  changesTo: { plan: PlanId; date: string } | null;
  /** The plan is paid time left after a cancel or an uninstall, until this date. */
  remainderUntil: string | null;
  /** A card (Stripe) plan moving to Shopify. */
  move: { founding: boolean } | null;
  /** Shopify route, once the store is known: its plan. */
  change: StoreChange | null;
};

const dollars = (n: number) => usd(n * 100);
const storeLabel = (s: { shopDomain: string; shopName: string | null }) => s.shopName || s.shopDomain;

function sitesLine(p: PickerPlan, route: PlanPickerProps["route"]): string {
  const sites = `${p.sites} ${p.sites === 1 ? "site" : "sites"}`;
  // Through Shopify, Agency stops at its included sites: no extra-site price exists there.
  if (route === "stripe" && p.id === "agency") return `${sites} included, then +${usd(EXTRA_SITE_CENTS.month)} per extra site each month`;
  return sites;
}

function pauseLine({ count, date }: { count: number; date: string | null }): string {
  const sites = count === 1 ? "newest site" : `${count} newest sites`;
  return date ? `I understand my ${sites} will pause when my card plan ends on ${date}.` : `I understand my ${sites} will pause.`;
}

/** What choosing `target` does in the store, by the server's own rule (`shopifyPlanMove`); null when there is nothing to say. */
function changeLine(change: PlanPickerProps["change"], target: { plan: PlanId; interval: Interval }): string | null {
  if (!change) return null;
  const move = shopifyPlanMove(change, target);
  if (move.when === "cycle_end") {
    if (move.undo) return `You keep ${PLANS[move.keeps].name}. ${change.nextCharge ? `Your next charge is on ${change.nextCharge}.` : "Your next charge is at the end of the cycle you have paid for."}`;
    // A test charge leaves no paid time, so nothing is kept until the cycle ends.
    if (change.test && !change.kept) return "This is a test charge, so your plan changes as soon as you approve it.";
    return `Your plan changes at the end of the cycle you have paid for. Until then you keep ${PLANS[move.keeps].name}.`;
  }
  if (move.when === "now" && move.forfeits) return `This plan starts, and is charged, today. The unused time on ${PLANS[move.forfeits].name} is not credited.`;
  return null;
}

const NOTE = "text-sm text-fog-300";

/**
 * HUI's own plan picker (spec D10): the three plans from PLANS, a monthly/annual switch and one
 * action (`choosePlan`) that routes on the server. Shopify route: Shopify's terms (Agency is 10
 * sites, no extra-site price, no done-for-you offer) and the charge is approved in Shopify.
 */
export function PlanPicker(props: PlanPickerProps) {
  const { route, plans, stores, billingShopName, pauseWarning, preselect, changesTo, remainderUntil, move } = props;
  const shopify = route === "shopify";
  const [state, action, pending] = useActionState<ChoosePlanResult | null, FormData>((_prev, fd) => choosePlan(fd), null);
  const usable = stores.filter((s) => !s.needsReinstall);
  const broken = stores.filter((s) => s.needsReinstall);
  const askStore = shopify && !billingShopName && stores.length > 1;
  const [shop, setShop] = useState(usable[0]?.shopDomain);
  const change = props.change ?? (askStore ? (stores.find((s) => s.shopDomain === shop)?.change ?? null) : null);
  // A test charge covers its own store only: there the choice changes that charge, not the account's plan.
  const onTest = shopify && change?.test === true;
  const current = onTest ? change.live : props.current;
  const [plan, setPlan] = useState<PlanId | null>(preselect?.plan ?? current?.plan ?? null);
  const [interval, setInterval] = useState<Interval>(preselect?.interval ?? current?.interval ?? "year");

  // The store that bills the plan, else the one a first charge would be made in.
  const willBillIn = !billingShopName && shopify && stores.length === 1 && usable.length === 1 ? storeLabel(usable[0]!) : null;
  // Paid time left (after a cancel or an uninstall) and a known store for the new plan: one line says both.
  const remainderIn = shopify && remainderUntil ? (billingShopName ?? willBillIn) : null;
  const blocked = shopify && usable.length === 0;
  const changes = shopify && plan !== null ? changeLine(change, { plan, interval }) : null;
  const confirmPause = shopify && !onTest && pauseWarning !== null && plan === "agency";
  // Shopify would start these at the wrong time (`ShopifyPlanState.locked`): the server refuses them too.
  const isLocked = (id: PlanId) => shopify && change !== null && shopifyPlanMove(change, { plan: id, interval }).when === "locked";
  const anyLocked = plans.some((p) => isLocked(p.id));
  const button = shopify ? "Continue to Shopify" : current ? "Change plan" : "Continue to checkout";

  return (
    <form action={action} className="space-y-6">
      {move ? <input type="hidden" name="move" value="on" /> : null}

      <fieldset className="space-y-2">
        <legend className="mb-3 text-[15px] font-semibold tracking-[-0.01em]">Plan</legend>
        {plans.map((p) => (
          <label
            key={p.id}
            className="flex cursor-pointer items-start gap-3 rounded-xl border border-ink-600 px-4 py-3 text-sm transition-colors duration-150 hover:border-ink-500 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50 has-[:checked]:border-accent-500/50 has-[:checked]:bg-accent-500/[0.05]"
          >
            <input
              type="radio"
              name="plan"
              value={p.id}
              required
              checked={plan === p.id}
              onChange={() => setPlan(p.id)}
              disabled={isLocked(p.id)}
              className="mt-1 accent-[var(--color-accent-500)]"
            />
            <span>
              <span className="font-medium text-fog-100">{p.name}</span>
              {current?.plan === p.id ? <span className="ml-2 text-fog-400">Current</span> : null}
              <span className="block text-fog-400">
                {dollars(p.monthlyUsd)}/mo or {dollars(p.yearlyUsd)}/yr. {sitesLine(p, route)}. {p.articlesPerSite} articles per site each month.
              </span>
            </span>
          </label>
        ))}
      </fieldset>

      <fieldset className="flex gap-6 text-sm">
        <legend className="sr-only">Billing period</legend>
        {(["month", "year"] as const).map((id) => (
          <label key={id} className="flex items-center gap-2 text-fog-100">
            <input type="radio" name="interval" value={id} checked={interval === id} onChange={() => setInterval(id)} />
            {id === "month" ? "Monthly" : "Annual"}
          </label>
        ))}
      </fieldset>

      {shopify ? (
        <div className="space-y-2">
          {remainderIn && remainderUntil ? (
            <p className={NOTE}>{shopifyNewPlanAfterRemainder(remainderUntil, remainderIn)}</p>
          ) : (
            <>
              {billingShopName ? <p className={NOTE}>{shopifyBilledThrough(billingShopName)}</p> : null}
              {willBillIn ? <p className={NOTE}>{onTest ? shopifyBilledThrough(willBillIn) : shopifyWillBillThrough(willBillIn)}</p> : null}
            </>
          )}
          {stores.length === 0 ? (
            <p role="status" className="rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-4 py-3 text-sm text-fog-200">
              {SHOPIFY_NO_STORE_INSTALLED}
            </p>
          ) : null}
          {askStore ? (
            <label className="flex flex-col gap-1.5 text-sm text-fog-200">
              Bill through
              <select name="shop" value={shop} onChange={(e) => setShop(e.target.value)} className={`${SELECT} max-w-sm`}>
                {stores.map((s) => (
                  <option key={s.shopDomain} value={s.shopDomain} disabled={s.needsReinstall}>
                    {storeLabel(s)}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {onTest ? <p className="text-sm text-amber-300">{SHOPIFY_TEST_CHARGE}</p> : null}
          {broken.map((s) => (
            <p key={s.shopDomain} role="status" className="rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-4 py-3 text-sm text-fog-200">
              HUI isn&apos;t installed in {storeLabel(s)}. Install it again from Apps in your Shopify admin to choose a plan.
            </p>
          ))}
        </div>
      ) : null}

      <div className="space-y-2">
        {anyLocked && change?.live && change.keptUntil ? (
          <p className={NOTE}>{shopifyPlanLockedMessage(change.live.plan, change.keptUntil)}</p>
        ) : shopify && changesTo ? (
          <p className={NOTE}>Your plan changes to {PLANS[changesTo.plan].name} on {changesTo.date}. Choosing another plan replaces that change.</p>
        ) : null}
        {shopify && remainderUntil && !remainderIn ? <p className={NOTE}>Your current plan runs until {remainderUntil}. A new plan starts, and is charged, today.</p> : null}
        {changes ? <p className={NOTE}>{changes}</p> : null}
        {shopify && move && !onTest ? <p className={NOTE}>Your card plan then ends at the end of its period.</p> : null}
        {shopify && move?.founding && !onTest ? <p className={`${NOTE} font-medium`}>Your founding discount does not carry over.</p> : null}
        {!shopify && current ? (
          <p className="text-sm text-fog-400">Upgrades are charged now, prorated. Downgrades become credit on your next invoice. Sites over the new plan&apos;s limit are paused, not deleted.</p>
        ) : null}
      </div>

      {confirmPause && pauseWarning ? (
        <label className="flex items-start gap-3 text-sm text-fog-100">
          <input type="checkbox" name="confirmPause" required className="mt-0.5 size-4 accent-[var(--color-accent-500)]" />
          {pauseLine(pauseWarning)}
        </label>
      ) : null}

      <div>
        <button
          type="submit"
          disabled={pending || plan === null || blocked || isLocked(plan)}
          className="inline-flex h-10 items-center rounded-full bg-fog-100 px-5 text-sm font-semibold text-ink-950 transition-colors duration-150 hover:bg-fog-200 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {button}
        </button>
        {shopify ? <p className="mt-2 text-xs text-fog-400">You approve the charge in Shopify. It appears on your Shopify bill.</p> : null}
        <p aria-live="polite" role={state && "error" in state ? "alert" : state ? "status" : undefined} className={`mt-3 text-sm ${state && "error" in state ? "text-rose-300" : "text-fog-200"}`}>
          {state?.message ?? ""}
        </p>
      </div>

      {shopify ? null : (
        <p className="border-t border-ink-700/80 pt-4 text-sm text-fog-400">
          Done-for-you: we run HUI for you, from {usd(DONE_FOR_YOU_FROM_CENTS)} per site each month.{" "}
          <a href="mailto:hello@huiformula.com?subject=Done-for-you" className="font-medium text-accent-400 underline-offset-4 hover:underline">
            Book a call
          </a>
        </p>
      )}
    </form>
  );
}
