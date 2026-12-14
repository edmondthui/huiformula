"use client";

import { useActionState } from "react";
import { connectWp, type ConnectWpState } from "@/app/sites/[siteId]/settings/actions";
import { Button } from "@/components/ui/button";

const input = "h-10 w-full rounded-lg border bg-background px-3 text-sm";
const initial: ConnectWpState = {};

/**
 * The WordPress connect form. The password field is uncontrolled and empty by default; React
 * resets the form after each submit, so it never comes back filled (`new-password` keeps the
 * browser from saving or filling it). Only the address and the username are prefilled, and
 * after a refusal they come back as typed.
 */
export function ConnectWpForm({ siteId, defaultUrl, defaultUser }: { siteId: string; defaultUrl: string; defaultUser: string }) {
  const [state, action, pending] = useActionState(connectWp.bind(null, siteId), initial);
  return (
    <form action={action} className="space-y-4">
      <div className="space-y-1">
        <label htmlFor="wp-url" className="block text-sm font-medium">WordPress address</label>
        <input id="wp-url" name="wpUrl" type="text" inputMode="url" required maxLength={300} defaultValue={state.wpUrl ?? defaultUrl} autoComplete="off" className={input} />
      </div>
      <div className="space-y-1">
        <label htmlFor="wp-user" className="block text-sm font-medium">Username</label>
        <input id="wp-user" name="wpUser" type="text" required maxLength={200} defaultValue={state.wpUser ?? defaultUser} autoComplete="off" className={input} />
      </div>
      <div className="space-y-1">
        <label htmlFor="wp-password" className="block text-sm font-medium">Application Password</label>
        <input id="wp-password" name="appPassword" type="password" required maxLength={200} autoComplete="new-password" className={input} aria-describedby="wp-password-help" />
        <p id="wp-password-help" className="text-sm text-muted-foreground">
          Create one in WordPress under Users → Profile → Application Passwords.
        </p>
      </div>
      <p aria-live="polite" role={state.error ? "alert" : undefined} className="text-sm">{state.error ?? ""}</p>
      <Button type="submit" disabled={pending}>{pending ? "Connecting" : "Connect WordPress"}</Button>
    </form>
  );
}
