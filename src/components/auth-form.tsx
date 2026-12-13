"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { authClient } from "@/lib/auth/client";
import { safeRedirectPath } from "@/lib/safe-redirect";

const input =
  "h-11 w-full rounded-lg border bg-card px-3 text-base outline-none focus-visible:ring-3 focus-visible:ring-ring/50";

/** Where the browser lands after verifying/signing in: the auto-request page, or a safe same-site path. */
function destination(url: string | null, next: string | null): string {
  if (url) return `/start?url=${encodeURIComponent(url)}`;
  return safeRedirectPath(next, "/");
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
    <main className="mx-auto w-full max-w-sm flex-1 px-5 py-16">
      <h1 className="font-heading text-3xl font-semibold">{signUp ? "Create your HUI account" : "Sign in to HUI"}</h1>
      {url ? (
        <p className="mt-2 text-sm text-muted-foreground">
          Your free audit of <span className="break-all font-medium text-foreground">{url}</span> starts once your email is verified.
        </p>
      ) : null}
      {googleEnabled ? (
        <>
          <button
            type="button" onClick={onGoogle} disabled={busy}
            className="mt-8 h-11 w-full rounded-lg border bg-card text-sm font-medium outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/60 disabled:opacity-60"
          >
            Continue with Google
          </button>
          <p className="mt-6 text-center text-xs text-muted-foreground">or use your email</p>
        </>
      ) : null}
      <form onSubmit={onSubmit} className={googleEnabled ? "mt-4 space-y-4" : "mt-8 space-y-4"}>
        <div>
          <label htmlFor="email" className="mb-1 block text-sm font-medium">Email</label>
          <input id="email" type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} className={input} />
        </div>
        <div>
          <label htmlFor="password" className="mb-1 block text-sm font-medium">Password</label>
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
          className="h-11 w-full rounded-lg bg-primary text-sm font-medium text-primary-foreground outline-none hover:bg-primary/90 focus-visible:ring-3 focus-visible:ring-ring/60 disabled:opacity-60"
        >
          {busy ? "Please wait" : signUp ? "Create account" : "Sign in"}
        </button>
        {signUp ? (
          <p className="text-xs text-muted-foreground">
            By creating an account you agree to the{" "}
            <Link href="/terms" className="underline underline-offset-4">Terms</Link> and{" "}
            <Link href="/privacy" className="underline underline-offset-4">Privacy Policy</Link>.
          </p>
        ) : null}
      </form>
      <p className="mt-6 text-sm text-muted-foreground">
        {signUp ? "Already have an account? " : "New to HUI? "}
        <Link href={`${signUp ? "/sign-in" : "/sign-up"}${carry}`} className="font-medium text-foreground underline underline-offset-4">
          {signUp ? "Sign in" : "Create an account"}
        </Link>
      </p>
    </main>
  );
}
