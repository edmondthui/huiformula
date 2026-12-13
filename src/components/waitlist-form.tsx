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

  if (state === "done") return <p role="status" className="font-medium">Thanks. HUI will email you when paid plans open.</p>;
  return (
    <form onSubmit={onSubmit} className="max-w-md">
      <label htmlFor="waitlist-email" className="mb-1 block text-sm font-medium">Email</label>
      <div className="flex gap-2">
        <input
          id="waitlist-email" type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)}
          className="h-11 flex-1 rounded-lg border bg-card px-3 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        />
        <button type="submit" disabled={state === "busy"} className="h-11 rounded-lg bg-primary px-5 text-sm font-medium text-primary-foreground outline-none hover:bg-primary/90 focus-visible:ring-3 focus-visible:ring-ring/60 disabled:opacity-60">
          Notify me
        </button>
      </div>
      {state === "error" ? <p role="alert" className="mt-2 text-sm text-destructive">Enter a valid email address and try again.</p> : null}
    </form>
  );
}
