"use client";

import { useState } from "react";

export function WaitlistForm() {
  const [email, setEmail] = useState("");
  const [state, setState] = useState<"idle" | "busy" | "done" | "error">("idle");

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setState("busy");
    try {
      const res = await fetch("/api/waitlist", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email }),
      });
      setState(res.ok ? "done" : "error");
    } catch {
      setState("error");
    }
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
      {state === "error" ? <p role="alert" className="mt-2 text-sm text-destructive">Enter a valid email address and try again.</p> : null}
    </form>
  );
}
