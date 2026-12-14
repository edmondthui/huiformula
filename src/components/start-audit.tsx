"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { DENIAL_MESSAGE } from "@/lib/free-audit/messages";
import { AuditScan, displayDomain } from "./audit-scan";
import { UrlForm } from "./url-form";
import { PAGE_PAD } from "@/components/ui/page-spacing";

type Outcome = { kind: "working" } | { kind: "denied"; reason: string };

/** Lands here after sign-up verification (or straight from the landing form): requests the free audit, then opens it. */
export function StartAudit() {
  const router = useRouter();
  const url = useSearchParams().get("url") ?? "";
  const [outcome, setOutcome] = useState<Outcome>({ kind: "working" });
  const requested = useRef(false);

  useEffect(() => {
    if (requested.current) return;
    requested.current = true;
    if (!url) {
      router.replace("/");
      return;
    }
    (async () => {
      let res: Response;
      try {
        res = await fetch("/api/free-audit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url }),
        });
      } catch {
        setOutcome({ kind: "denied", reason: "network" });
        return;
      }
      if (res.status === 401) {
        router.replace(`/sign-up?url=${encodeURIComponent(url)}`);
        return;
      }
      const body = (await res.json().catch(() => null)) as { kind?: string; runId?: string; reason?: string } | null;
      if (body?.runId && (body.kind === "started" || body.kind === "queued")) {
        router.replace(`/audits/${body.runId}`);
      } else {
        setOutcome({ kind: "denied", reason: body?.reason ?? "network" });
      }
    })();
  }, [url, router]);

  if (outcome.kind === "working") {
    return (
      <main className={`mx-auto w-full max-w-xl flex-1 ${PAGE_PAD}`} aria-busy="true">
        <h1 className="font-heading text-3xl font-semibold">Starting your audit</h1>
        <p role="status" className="mt-3 break-all text-muted-foreground">Checking {url} with HUI.</p>
        <div className="mt-10">
          <AuditScan domain={displayDomain(url)} />
        </div>
      </main>
    );
  }

  const { reason } = outcome;
  if (reason === "invalid_url") {
    return <InvalidUrl url={url} />;
  }
  return (
    <main className={`mx-auto w-full max-w-md flex-1 ${PAGE_PAD}`}>
      <h1 className="font-heading text-3xl font-semibold">Your audit has not started</h1>
      <p role="alert" className="mt-3">{DENIAL_MESSAGE[reason] ?? "Something went wrong reaching HUI. Please try again."}</p>
      <div className="mt-6 flex gap-4 text-sm">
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
