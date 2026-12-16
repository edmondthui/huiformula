"use client";

import { useActionState } from "react";
import { saveStorefrontPassword, type StorefrontPasswordState } from "@/app/(app)/sites/[siteId]/settings/actions";
import { Button } from "@/components/ui/button";

export const STOREFRONT_PASSWORD_SAVED = "Storefront password saved";

const input = "h-10 w-full rounded-lg border border-ink-600 bg-ink-950 px-3 text-sm text-fog-100 outline-none transition-[border-color] duration-150 hover:border-ink-500 focus-visible:border-accent-500/60";
const initial: StorefrontPasswordState = {};

/**
 * The password of a password-protected Shopify storefront, so HUI's crawl can read the store's
 * pages. `saved` says only whether one is stored: the password never comes back to the page. The
 * field is uncontrolled and empty, and React resets the form after each submit.
 */
export function StorefrontPasswordForm({ siteId, saved }: { siteId: string; saved: boolean }) {
  const [state, action, pending] = useActionState(saveStorefrontPassword.bind(null, siteId), initial);
  const isSaved = state.saved ?? saved;
  return (
    <div className="space-y-3 border-t border-ink-700/80 pt-5">
      <h3 className="text-sm font-semibold text-fog-100">Storefront password</h3>
      {isSaved ? (
        <form action={action} className="flex flex-wrap items-center gap-3">
          <p role="status" className="text-sm text-fog-200">{STOREFRONT_PASSWORD_SAVED}</p>
          <input type="hidden" name="storefrontPassword" value="" />
          <Button type="submit" variant="outline" size="sm" disabled={pending}>Remove</Button>
        </form>
      ) : (
        <form action={action} className="space-y-3">
          <div className="space-y-1">
            <label htmlFor="storefront-password" className="block text-sm font-medium text-fog-200">Storefront password</label>
            <input id="storefront-password" name="storefrontPassword" type="password" required maxLength={200} autoComplete="new-password" className={input} aria-describedby="storefront-password-help" />
            <p id="storefront-password-help" className="text-sm text-fog-400">
              Only needed while your store is behind a password. You&apos;ll find it in Shopify admin → Online Store → Preferences.
            </p>
          </div>
          <p aria-live="polite" role={state.error ? "alert" : undefined} className="text-sm text-rose-300">{state.error ?? ""}</p>
          <Button type="submit" variant="outline" size="sm" disabled={pending}>{pending ? "Checking" : "Save password"}</Button>
        </form>
      )}
    </div>
  );
}
