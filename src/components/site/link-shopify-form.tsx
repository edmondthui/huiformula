"use client";

import { useActionState } from "react";
import { linkShopifyStoreAction, type LinkShopifyState } from "@/app/(app)/shopify/link/actions";
import Link from "next/link";
import { PLAN_PICKER_PATH } from "@/lib/billing/plan-links";
import { CONFIRM_EXTRA_SITE_COPY } from "@/components/dashboard/add-site-form";
import { Button, buttonVariants } from "@/components/ui/button";
import { MOVE_PLAN_LABEL, movePlanHref, SHOPIFY_PLAN_LAST_STEP, shopifyMovePlan } from "./shopify-plan";

const initial: LinkShopifyState = {};

/**
 * Linked, but HUI may not write to the store yet: choose a plan in HUI's picker (the charge is
 * approved in Shopify), or, for a plan billed by card, move it to Shopify with its tier and
 * interval preselected (spec D2).
 */
function ChoosePlanStep(step: NonNullable<LinkShopifyState["choosePlan"]>) {
  const move = step.reason === "move_from_stripe" ? step : null;
  return (
    <div className="space-y-4">
      <p role="status" className="text-sm text-fog-100">{move ? shopifyMovePlan(move.plan) : SHOPIFY_PLAN_LAST_STEP}</p>
      <div className="flex flex-wrap items-center gap-3">
        <Link href={move ? movePlanHref(move.plan, move.interval) : PLAN_PICKER_PATH} className={buttonVariants({ variant: "default", size: "sm" })}>
          {move ? MOVE_PLAN_LABEL : "Choose a plan"}
        </Link>
        <Link href={`/sites/${step.siteId}/settings?shopify=connected`} className="text-sm font-medium text-accent-400 underline-offset-4 hover:underline">
          Go to the site&apos;s settings
        </Link>
      </div>
    </div>
  );
}

/**
 * Links the store in this browser's store pass to one of the account's sites: a radio per site on
 * the store's domain, or one to add the store's domain when there is none. The store itself is
 * never a form field: the action reads it from the pass. Once linked while HUI may not write to
 * the store, it shows the last step instead: choosing a plan, or moving a card plan to Shopify.
 * When the new site is a billed extra site, it asks first, with the price "Add a site" shows.
 */
export function LinkShopifyForm({
  store,
  sites,
  newSiteDomain,
}: {
  store: { name: string | null; shopDomain: string };
  sites: { id: string; domain: string }[];
  newSiteDomain: string | null;
}) {
  const [state, action, pending] = useActionState(linkShopifyStoreAction, initial);
  if (state.choosePlan) return <ChoosePlanStep {...state.choosePlan} />;
  if (state.confirmExtraSite) {
    return (
      <form action={action} className="space-y-4">
        <input type="hidden" name="siteId" value="new" />
        <input type="hidden" name="confirmExtraSite" value="1" />
        {newSiteDomain ? <p className="break-all font-mono text-sm text-fog-100">{newSiteDomain}</p> : null}
        <p role="alert" className="text-sm text-fog-200">{CONFIRM_EXTRA_SITE_COPY}</p>
        <Button type="submit" disabled={pending}>{pending ? "Adding" : "Add it and connect"}</Button>
      </form>
    );
  }
  const options = sites.length > 0 ? sites.map((s) => ({ value: s.id, label: s.domain })) : newSiteDomain ? [{ value: "new", label: `Add ${newSiteDomain} to HUI` }] : [];
  return (
    <form action={action} className="space-y-5">
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm [&_dd]:text-fog-100">
        {store.name ? (
          <>
            <dt className="text-fog-400">Store</dt>
            <dd>{store.name}</dd>
          </>
        ) : null}
        <dt className="text-fog-400">Address</dt>
        <dd className="break-all font-mono">{store.shopDomain}</dd>
      </dl>
      <fieldset className="space-y-2">
        <legend className="mb-2 text-sm font-medium text-fog-200">Connect it to</legend>
        {options.map((o) => (
          <label key={o.value} className="flex items-center gap-2.5 text-sm text-fog-100">
            <input type="radio" name="siteId" value={o.value} defaultChecked={options.length === 1} required className="size-4 accent-accent-500" />
            {o.label}
          </label>
        ))}
      </fieldset>
      <p aria-live="polite" role={state.error ? "alert" : undefined} className="text-sm text-rose-300">{state.error ?? ""}</p>
      <Button type="submit" disabled={pending || options.length === 0}>{pending ? "Connecting" : "Connect this store"}</Button>
    </form>
  );
}
