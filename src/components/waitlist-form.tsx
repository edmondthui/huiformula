"use client";

import { useState } from "react";
import { useTurnstile } from "@/components/turnstile";

const ERROR_TEXT = {
  error: "Enter a valid email address and try again.",
  captcha: "HUI could not confirm you are a person. Try again.",
  pending: "Still running a quick security check. Try again in a moment.",
} as const;

export function WaitlistForm() {
  const [email, setEmail] = useState("");
  const [state, setState] = useState<"idle" | "busy" | "done" | "error" | "captcha" | "pending">("idle");
  const turnstile = useTurnstile("waitlist");

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (turnstile.enabled && !turnstile.token) {
      // The widget failed to load or errored: start it over so the next click has a token.
      if (turnstile.error) turnstile.reset();
      setState(turnstile.error ? "captcha" : "pending");
      return;
    }
    setState("busy");
    try {
      const res = await fetch("/api/waitlist", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(turnstile.enabled ? { email, turnstileToken: turnstile.token } : { email }),
      });
      if (res.ok) {
        setState("done");
        return;
      }
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      setState(body?.error === "captcha_failed" ? "captcha" : "error");
    } catch {
      setState("error");
    }
    // The token was spent (verified once); get a fresh one for the retry.
    if (turnstile.enabled) turnstile.reset();
  }

  if (state === "done") return <p role="status" className="flex items-center gap-2 font-medium text-accent-300">Thanks. HUI will email you when paid plans open.</p>;
  return (
    <form onSubmit={onSubmit} className="max-w-md">
      <label htmlFor="waitlist-email" className="mb-2 block text-xs font-semibold uppercase tracking-[0.14em] text-fog-500">Email</label>
      <div className="flex gap-2">
        <input
          id="waitlist-email" type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)}
          placeholder="you@company.com"
          className="h-11 min-w-0 flex-1 rounded-full border border-ink-600 bg-ink-950/60 px-4 text-sm text-fog-100 outline-none transition-colors placeholder:text-fog-600 focus:border-accent-500/60 focus-visible:outline-none"
        />
        <button type="submit" disabled={state === "busy"} className="h-11 shrink-0 rounded-full bg-accent-500 px-5 text-sm font-medium text-ink-950 transition-colors hover:bg-accent-400 disabled:opacity-60">
          Notify me
        </button>
      </div>
      {turnstile.widget}
      {state === "error" || state === "captcha" || state === "pending" ? (
        <p role="alert" className="mt-2 text-sm text-destructive">{ERROR_TEXT[state]}</p>
      ) : null}
    </form>
  );
}
