"use client";

import { useActionState } from "react";
import {
  connectWp,
  startWpConnect,
  type ConnectWpState,
  type StartWpState,
} from "@/app/(app)/sites/[siteId]/settings/actions";
import { Button } from "@/components/ui/button";

const input = "h-10 w-full rounded-lg border border-ink-600 bg-ink-950 px-3 text-sm text-fog-100 outline-none transition-[border-color] duration-150 hover:border-ink-500 focus-visible:border-accent-500/60";
const initial: ConnectWpState = {};
const initialStart: StartWpState = {};

/**
 * One-click connect: the owner presses Connect WordPress, clicks Approve in their own
 * wp-admin, and WordPress sends HUI a new Application Password. The manual form below stays
 * for sites where that screen is turned off.
 */
export function ConnectWpForm({ siteId, defaultUrl, defaultUser }: { siteId: string; defaultUrl: string; defaultUser: string }) {
  const [state, action, pending] = useActionState(startWpConnect.bind(null, siteId), initialStart);
  return (
    <div className="space-y-4">
      <form action={action} className="space-y-4">
        <div className="space-y-1">
          <label htmlFor="wp-connect-url" className="block text-sm font-medium text-fog-200">WordPress address</label>
          <input id="wp-connect-url" name="wpUrl" type="text" inputMode="url" required maxLength={300} defaultValue={state.wpUrl ?? defaultUrl} autoComplete="off" className={input} aria-describedby="wp-connect-help" />
          <p id="wp-connect-help" className="text-sm text-fog-400">
            You&apos;ll go to your WordPress admin to click Approve, then come straight back. Sign in as an
            Administrator so HUI can also manage robots.txt, llms.txt and title templates.
          </p>
        </div>
        <p aria-live="polite" role={state.error ? "alert" : undefined} className="text-sm text-rose-300">{state.error ?? ""}</p>
        <Button type="submit" disabled={pending}>{pending ? "Opening WordPress" : "Connect WordPress"}</Button>
      </form>
      <details className="text-sm">
        <summary className="cursor-pointer text-fog-400 transition-colors duration-150 hover:text-fog-100">Connect with an Application Password instead</summary>
        <div className="pt-4">
          <ManualConnectForm siteId={siteId} defaultUrl={defaultUrl} defaultUser={defaultUser} />
        </div>
      </details>
    </div>
  );
}

/**
 * The manual connect form. The password field is uncontrolled and empty by default; React
 * resets the form after each submit, so it never comes back filled (`new-password` keeps the
 * browser from saving or filling it). Only the address and the username are prefilled, and
 * after a refusal they come back as typed.
 */
function ManualConnectForm({ siteId, defaultUrl, defaultUser }: { siteId: string; defaultUrl: string; defaultUser: string }) {
  const [state, action, pending] = useActionState(connectWp.bind(null, siteId), initial);
  return (
    <form action={action} className="space-y-4">
      <div className="space-y-1">
        <label htmlFor="wp-url" className="block text-sm font-medium text-fog-200">WordPress address</label>
        <input id="wp-url" name="wpUrl" type="text" inputMode="url" required maxLength={300} defaultValue={state.wpUrl ?? defaultUrl} autoComplete="off" className={input} />
      </div>
      <div className="space-y-1">
        <label htmlFor="wp-user" className="block text-sm font-medium text-fog-200">Username</label>
        <input id="wp-user" name="wpUser" type="text" required maxLength={200} defaultValue={state.wpUser ?? defaultUser} autoComplete="off" className={input} />
      </div>
      <div className="space-y-1">
        <label htmlFor="wp-password" className="block text-sm font-medium text-fog-200">Application Password</label>
        <input id="wp-password" name="appPassword" type="password" required maxLength={200} autoComplete="new-password" className={input} aria-describedby="wp-password-help" />
        <p id="wp-password-help" className="text-sm text-fog-400">
          Create one in WordPress under Users → Profile → Application Passwords.
        </p>
      </div>
      <p aria-live="polite" role={state.error ? "alert" : undefined} className="text-sm text-rose-300">{state.error ?? ""}</p>
      <Button type="submit" variant="outline" disabled={pending}>{pending ? "Connecting" : "Connect with password"}</Button>
    </form>
  );
}
