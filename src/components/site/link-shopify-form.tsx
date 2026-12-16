"use client";

import { useActionState } from "react";
import { linkShopifyStoreAction, type LinkShopifyState } from "@/app/(app)/shopify/link/actions";
import { Button } from "@/components/ui/button";

const initial: LinkShopifyState = {};

/**
 * Links the store in this browser's store pass to one of the account's sites: a radio per site on
 * the store's domain, or one to add the store's domain when there is none. The store itself is
 * never a form field: the action reads it from the pass.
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
