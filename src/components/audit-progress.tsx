"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { FREE_AUDIT_AGAIN_TEXT, freeAuditAgainHref } from "@/lib/free-audit/messages";

type Status = "queued" | "running" | "succeeded" | "failed";

const STAGES = [
  ["Crawling", "Reading your pages, sitemap and robots.txt."],
  ["Checking", "Running technical, on-page and structured-data checks."],
  ["Measuring speed", "Pulling real speed data from Google when it exists."],
  ["AI review", "A model reads sample pages for content quality and AI readiness."],
  ["Scoring", "Weighing what was measured into one score."],
];

function elapsed(seconds: number): string {
  const m = Math.floor(seconds / 60);
  return `${m}:${String(seconds % 60).padStart(2, "0")}`;
}

export function AuditProgress({
  runId,
  domain,
  siteUrl,
  mode,
  initialStatus,
  initialError,
}: {
  runId: string;
  domain: string;
  siteUrl: string;
  mode: "free" | "paid";
  initialStatus: Status;
  initialError: string | null;
}) {
  const router = useRouter();
  const [status, setStatus] = useState<Status>(initialStatus);
  const [error, setError] = useState(initialError);
  const [seconds, setSeconds] = useState(0);

  useEffect(() => {
    if (status === "succeeded" || status === "failed") return;
    const tick = setInterval(() => setSeconds((s) => s + 1), 1000);
    const poll = setInterval(async () => {
      try {
        const res = await fetch(`/api/runs/${runId}`, { cache: "no-store" });
        if (!res.ok) return;
        const body = (await res.json()) as { status: Status; error?: string };
        if (body.status === "succeeded") router.refresh();
        setError(body.error ?? null);
        setStatus(body.status);
      } catch {
        // Transient network error: keep polling.
      }
    }, 3000);
    return () => {
      clearInterval(tick);
      clearInterval(poll);
    };
  }, [status, runId, router]);

  if (status === "failed") {
    return (
      <div role="alert" className="rounded-2xl border border-red-200 bg-red-50 p-6 sm:p-8">
        <h1 className="font-heading text-2xl font-semibold">The audit of {domain} did not finish</h1>
        {error ? <p className="mt-3 text-sm">{error}</p> : null}
        {mode === "free" ? (
          <p className="mt-3 text-sm">
            This did not use up your free audit.{" "}
            <Link href={freeAuditAgainHref(siteUrl)} className="font-medium underline underline-offset-4">
              {FREE_AUDIT_AGAIN_TEXT}
            </Link>
            .
          </p>
        ) : (
          <Link href="/" className="mt-5 inline-block text-sm font-medium underline underline-offset-4">Back to HUI</Link>
        )}
      </div>
    );
  }

  if (status === "succeeded") {
    return <p role="status" className="text-muted-foreground">Your report is ready. Loading it now.</p>;
  }

  const queued = status === "queued";
  return (
    <div>
      <h1 className="font-heading text-3xl font-semibold break-all">{queued ? "Your audit is waiting its turn" : `Auditing ${domain}`}</h1>
      {queued ? (
        <p role="status" className="mt-3 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-950">
          High demand: we&apos;ll email you when it&apos;s ready. You can close this page.
        </p>
      ) : (
        <p role="status" className="mt-3 text-muted-foreground">
          This usually takes a few minutes. This page updates by itself. Time on this page: <span className="tabular-nums">{elapsed(seconds)}</span>
        </p>
      )}
      <div className="mt-6 h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
        <div className="h-full w-1/3 animate-[hui-slide_1.6s_ease-in-out_infinite] rounded-full bg-primary motion-reduce:animate-none" />
      </div>
      <h2 className="mt-8 font-heading text-lg font-semibold">What HUI checks</h2>
      <ul className="mt-3 space-y-3">
        {STAGES.map(([name, body]) => (
          <li key={name}>
            <p className="font-medium">{name}</p>
            <p className="text-sm text-muted-foreground">{body}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}
