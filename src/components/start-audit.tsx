"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { DENIAL_MESSAGE } from "@/lib/free-audit/messages";
import { AuditScan, displayDomain } from "./audit-scan";
import { UrlForm } from "./url-form";
import { PAGE_PAD } from "@/components/ui/page-spacing";
import { useTurnstile } from "@/components/turnstile";

type Outcome = { kind: "working" } | { kind: "denied"; reason: string };

/** Lands here after sign-up verification (or straight from the landing form): requests the free audit, then opens it. */
export function StartAudit() {
  const router = useRouter();
  const url = useSearchParams().get("url") ?? "";
  const [outcome, setOutcome] = useState<Outcome>({ kind: "working" });
  const requested = useRef(false);
  const turnstile = useTurnstile("free_audit");
  const { enabled: captchaOn, token } = turnstile;

  useEffect(() => {
    if (requested.current) return;
    if (!url) {
      requested.current = true;
      router.replace("/");
      return;
    }
    // With Turnstile on, wait for its token (usually automatic, sometimes one click) before requesting.
    if (captchaOn && !token) return;
    requested.current = true;
    (async () => {
      let res: Response;
      try {
        res = await fetch("/api/free-audit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(captchaOn ? { url, turnstileToken: token } : { url }),
        });
      } catch {
        setOutcome({ kind: "denied", reason: "network" });
        return;
      }
      if (res.status === 401) {
        router.replace(`/sign-up?url=${encodeURIComponent(url)}`);
        return;
      }
      const body = (await res.json().catch(() => null)) as { kind?: string; runId?: string; reason?: string; error?: string } | null;
      if (body?.runId && (body.kind === "started" || body.kind === "queued")) {
        router.replace(`/audits/${body.runId}`);
      } else if (body?.error === "captcha_failed" || body?.error === "captcha_unavailable") {
        setOutcome({ kind: "denied", reason: body.error });
      } else {
        setOutcome({ kind: "denied", reason: body?.reason ?? "network" });
      }
    })();
  }, [url, router, captchaOn, token]);

  /** Captcha denials are retryable in place: a fresh widget (and token) mounts with the working screen. */
  function retry() {
    turnstile.reset();
    requested.current = false;
    setOutcome({ kind: "working" });
  }

  // The widget could not load (blocked script, Cloudflare error): show the captcha denial with a retry.
  const shown: Outcome = outcome.kind === "working" && turnstile.error ? { kind: "denied", reason: "captcha_failed" } : outcome;

  if (shown.kind === "working") {
    return (
      <main className={`mx-auto w-full max-w-xl flex-1 ${PAGE_PAD}`} aria-busy="true">
        <h1 className="font-heading text-3xl font-semibold">Starting your audit</h1>
        <p role="status" className="mt-3 break-all text-muted-foreground">Checking {url} with HUI.</p>
        {turnstile.widget}
        <div className="mt-10">
          <AuditScan domain={displayDomain(url)} />
        </div>
      </main>
    );
  }

  const { reason } = shown;
  const captchaDenied = reason === "captcha_failed" || reason === "captcha_unavailable";
  if (reason === "invalid_url") {
    return <InvalidUrl url={url} />;
  }
  return (
    <main className={`mx-auto w-full max-w-md flex-1 ${PAGE_PAD}`}>
      <h1 className="font-heading text-3xl font-semibold">Your audit has not started</h1>
      <p role="alert" className="mt-3">{DENIAL_MESSAGE[reason] ?? "Something went wrong reaching HUI. Please try again."}</p>
      <div className="mt-6 flex gap-4 text-sm">
        {captchaDenied ? (
          <button type="button" onClick={retry} className="cursor-pointer font-medium underline underline-offset-4">Try again</button>
        ) : null}
        {reason === "email_unverified" ? (
          <Link className="font-medium underline underline-offset-4" href={`/verify?url=${encodeURIComponent(url)}`}>Verify your email</Link>
        ) : null}
        <Link className="font-medium underline underline-offset-4" href="/">Back to HUI</Link>
      </div>
    </main>
  );
}

function InvalidUrl({ url }: { url: string }) {
  return (
    <main className={`mx-auto w-full max-w-xl flex-1 ${PAGE_PAD}`}>
      <h1 className="font-heading text-3xl font-semibold">Check the website address</h1>
      <div className="mt-6">
        <UrlForm initialUrl={url} initialError={DENIAL_MESSAGE.invalid_url} />
      </div>
    </main>
  );
}
