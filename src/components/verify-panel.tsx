"use client";

import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { authClient } from "@/lib/auth/client";
import { authDestination } from "@/lib/safe-redirect";
import { PAGE_PAD } from "@/components/ui/page-spacing";

export function VerifyPanel() {
  const params = useSearchParams();
  const email = params.get("email") ?? "";
  const url = params.get("url");
  const next = params.get("next");
  const [state, setState] = useState<"idle" | "sent" | "error">("idle");

  async function resend() {
    // Same return as the sign-up form: the audit url first, else a safe same-site `next`.
    const callbackURL = authDestination(url, next);
    const res = await authClient.sendVerificationEmail({ email, callbackURL });
    setState(res.error ? "error" : "sent");
  }

  return (
    <main className={`mx-auto w-full max-w-md flex-1 ${PAGE_PAD}`}>
      <div className="card-hairline glass rounded-3xl px-6 py-10 sm:px-10">
      <h1 className="text-3xl font-semibold">Check your inbox</h1>
      <p className="mt-3 text-muted-foreground">
        {email ? <>HUI sent a verification link to <span className="font-medium text-foreground">{email}</span>. </> : "HUI sent you a verification link. "}
        Open it to confirm your email{url ? <>, and your free audit of <span className="break-all font-medium text-foreground">{url}</span> starts automatically</> : null}.
      </p>
      {email ? (
        <div className="mt-6">
          <button
            type="button" onClick={resend}
            className="h-10 rounded-full border border-ink-600 px-4 text-sm text-fog-300 transition-colors hover:border-accent-500/40 hover:text-accent-400"
          >
            Resend the email
          </button>
          <p role="status" className="mt-2 text-sm text-muted-foreground">
            {state === "sent" ? "Sent. It can take a minute to arrive." : state === "error" ? "Could not resend right now. Try again shortly." : ""}
          </p>
        </div>
      ) : null}
      </div>
    </main>
  );
}
