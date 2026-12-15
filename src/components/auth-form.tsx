"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { authClient } from "@/lib/auth/client";
import { safeRedirectPath } from "@/lib/safe-redirect";
import { PAGE_PAD } from "@/components/ui/page-spacing";

const input =
  "h-11 w-full rounded-full border border-ink-600 bg-ink-950/60 px-4 text-base text-fog-100 outline-none transition-colors placeholder:text-fog-600 focus:border-accent-500/60 focus-visible:outline-none";

/** Where the browser lands after verifying/signing in: the auto-request page, or a safe same-site path. */
function destination(url: string | null, next: string | null): string {
  if (url) return `/start?url=${encodeURIComponent(url)}`;
  return safeRedirectPath(next, "/dashboard");
}

/**
 * `googleEnabled` comes from the server page (Google OAuth configured); the button is only
 * rendered then, so it can never lead to a provider error.
 */
export function AuthForm({ mode, googleEnabled = false }: { mode: "sign-up" | "sign-in"; googleEnabled?: boolean }) {
  const router = useRouter();
  const params = useSearchParams();
  const url = params.get("url");
  const next = params.get("next");
  const carry = url ? `?url=${encodeURIComponent(url)}` : next ? `?next=${encodeURIComponent(next)}` : "";
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const signUp = mode === "sign-up";

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    const callbackURL = destination(url, next);
    const verifyHref = `/verify?email=${encodeURIComponent(email)}${url ? `&url=${encodeURIComponent(url)}` : ""}`;
    const res = signUp
      ? await authClient.signUp.email({ email, password, name: email.split("@")[0] || "HUI user", callbackURL })
      : await authClient.signIn.email({ email, password, callbackURL });
    setBusy(false);
    if (res.error) {
      if (res.error.status === 403) return router.push(verifyHref);
      setError(res.error.message || "Something went wrong. Check your details and try again.");
      return;
    }
    router.push(signUp ? verifyHref : callbackURL);
  }

  async function onGoogle() {
    setBusy(true);
    setError("");
    // Google verifies the email, so the user can go straight to the audit (or a safe same-site path).
    const res = await authClient.signIn.social({ provider: "google", callbackURL: destination(url, next) });
    if (res?.error) {
      setBusy(false);
      setError(res.error.message || "Google sign-in did not work. Try again or use your email.");
    }
  }

  return (
    <main className={`mx-auto w-full max-w-md flex-1 ${PAGE_PAD}`}>
      <div className="card-hairline glass relative overflow-hidden rounded-3xl px-6 py-10 sm:px-10">
      <div aria-hidden className="pointer-events-none absolute inset-0 opacity-70" style={{ background: "radial-gradient(80% 60% at 50% 0%, #9bfd5c1a 0%, transparent 70%)" }} />
      <div className="relative">
      <h1 className="text-3xl font-semibold">{signUp ? "Create your HUI account" : "Sign in to HUI"}</h1>
      {url ? (
        <p className="mt-2 text-sm text-muted-foreground">
          Your free audit of <span className="break-all font-medium text-foreground">{url}</span> starts once your email is verified.
        </p>
      ) : null}
      {googleEnabled ? (
        <>
          <button
            type="button" onClick={onGoogle} disabled={busy}
            className="glass mt-8 h-11 w-full rounded-full text-sm font-medium text-fog-100 transition-colors hover:border-accent-500/40 hover:text-white disabled:opacity-60"
          >
            Continue with Google
          </button>
          <p className="mt-6 text-center text-xs text-muted-foreground">or use your email</p>
        </>
      ) : null}
      <form onSubmit={onSubmit} className={googleEnabled ? "mt-4 space-y-4" : "mt-8 space-y-4"}>
        <div>
          <label htmlFor="email" className="mb-1.5 block px-1 text-sm font-medium text-fog-200">Email</label>
          <input id="email" type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} className={input} />
        </div>
        <div>
          <label htmlFor="password" className="mb-1.5 block px-1 text-sm font-medium text-fog-200">Password</label>
          <input
            id="password" type="password" required minLength={8}
            autoComplete={signUp ? "new-password" : "current-password"}
            value={password} onChange={(e) => setPassword(e.target.value)} className={input}
          />
          {signUp ? <p className="mt-1 text-xs text-muted-foreground">At least 8 characters.</p> : null}
        </div>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <button
          type="submit" disabled={busy}
          className="btn-shine h-11 w-full rounded-full bg-accent-500 text-sm font-semibold text-ink-950 shadow-[0_8px_32px_-8px_rgba(155,253,92,0.6)] transition-colors hover:bg-accent-400 disabled:opacity-60"
        >
          {busy ? "Please wait" : signUp ? "Create account" : "Sign in"}
        </button>
      </form>
      {/* Below both buttons, so it covers Google and email, on sign-in as well as sign-up. */}
      <p className="mt-4 text-xs text-muted-foreground">
        By continuing{googleEnabled ? " with Google or email" : ""}, you agree to the{" "}
        <Link href="/terms" className="underline underline-offset-4">Terms</Link> and{" "}
        <Link href="/privacy" className="underline underline-offset-4">Privacy Policy</Link>.
      </p>
      <p className="mt-6 text-sm text-muted-foreground">
        {signUp ? "Already have an account? " : "New to HUI? "}
        <Link href={`${signUp ? "/sign-in" : "/sign-up"}${carry}`} className="font-medium text-foreground underline underline-offset-4">
          {signUp ? "Sign in" : "Create an account"}
        </Link>
      </p>
      </div>
      </div>
    </main>
  );
}
