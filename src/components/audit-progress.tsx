"use client";

import { useRealtimeRun } from "@trigger.dev/react-hooks";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AuditScan } from "./audit-scan";
import { PLAN_LINK_LABEL, PRICING_PATH } from "@/lib/billing/plan-links";
import type { RunMode } from "@/lib/db/schema";
import { FREE_AUDIT_AGAIN_TEXT, freeAuditAgainHref } from "@/lib/free-audit/messages";

/** `skipped`: a paid audit refused because its site was paused (stored as succeeded with the paused reason). */
type Status = "queued" | "running" | "succeeded" | "failed" | "skipped";

export interface RunRealtime {
  triggerRunId: string;
  token: string;
}

interface RunBody {
  status: Status;
  error?: string;
  realtime?: RunRealtime | null;
}

/** Pipeline stage keys (AuditStage) in order, with the label and description shown for each. */
const STAGES = [
  ["crawling", "Crawling", "Reading your pages, sitemap and robots.txt."],
  ["checking", "Checking", "Running technical, on-page and structured-data checks."],
  ["speed", "Measuring speed", "Pulling real speed data from Google when it exists."],
  ["ai_review", "AI review", "A model reads sample pages for content quality and AI readiness."],
  ["scoring", "Scoring", "Weighing what was measured into one score."],
] as const;

/** A Trigger.dev run in one of these states will not report anything further. */
const TERMINAL_RUN_STATUSES = new Set(["COMPLETED", "FAILED", "CRASHED", "CANCELED", "SYSTEM_FAILURE", "TIMED_OUT", "EXPIRED", "INTERRUPTED"]);
const POLL_MS = 15_000;
/** Safety check while realtime looks healthy: a stream can stall silently and never report the end. */
const CHECK_MS = 20_000;

type RealtimeRunState = ReturnType<typeof useRealtimeRun>["run"];

function subscribeVisibility(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

/** False while the tab is in the background: no point asking the server for a page nobody sees. */
function usePageVisible(): boolean {
  return useSyncExternalStore(subscribeVisibility, () => document.visibilityState !== "hidden", () => true);
}

/**
 * Owns one realtime subscription. useRealtimeRun does not resubscribe when its accessToken changes
 * and never clears its error, so the parent mounts this with key={token}: a fresh token from a poll
 * means a fresh subscription with a clean error state.
 */
function RealtimeSubscriber({
  rt,
  enabled,
  onUpdate,
}: {
  rt: RunRealtime;
  enabled: boolean;
  onUpdate: (token: string, run: RealtimeRunState, error: Error | undefined) => void;
}) {
  const { run, error } = useRealtimeRun(rt.triggerRunId, { accessToken: rt.token, enabled });
  useEffect(() => {
    onUpdate(rt.token, run, error);
  }, [rt.token, run, error, onUpdate]);
  return null;
}

export function AuditProgress({
  runId,
  domain,
  siteUrl,
  mode,
  initialStatus,
  initialError,
  realtime,
  plansHref = PRICING_PATH,
}: {
  runId: string;
  domain: string;
  siteUrl: string;
  mode: RunMode;
  initialStatus: Status;
  initialError: string | null;
  /** Read-only per-run credentials, or null while the run has no Trigger run yet. */
  realtime: RunRealtime | null;
  /** Where "See plans" leads this account (`planDestination`); the public pricing page without one. */
  plansHref?: string;
}) {
  const router = useRouter();
  const [status, setStatus] = useState<Status>(initialStatus);
  const [error, setError] = useState(initialError);
  const [rt, setRt] = useState<RunRealtime | null>(realtime);
  const [rtDone, setRtDone] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const settling = useRef(false);

  const [sub, setSub] = useState<{ token: string; run: RealtimeRunState; error: Error | undefined } | null>(null);
  // True from a subscription error until the replacement subscription delivers data.
  const [degraded, setDegraded] = useState(false);

  const finished = status === "succeeded" || status === "failed" || status === "skipped";
  const onUpdate = useCallback((token: string, r: RealtimeRunState, e: Error | undefined) => {
    setSub({ token, run: r, error: e });
    if (e) setDegraded(true);
    else if (r) setDegraded(false);
  }, []);
  // Only what the current token's subscription reported counts.
  const run = sub && rt && sub.token === rt.token ? sub.run : undefined;

  // The database is the source of truth: a Trigger run can complete while the HUI run failed.
  // `adoptToken`: take a fresh realtime token from the response (fallback polling). The safety check
  // passes false: it asks the route not to mint one (`?realtime=0`, a Trigger.dev API call) and must
  // not resubscribe a healthy stream every time it looks.
  const syncFromDb = useCallback(async (adoptToken = true) => {
    try {
      const res = await fetch(`/api/runs/${runId}${adoptToken ? "" : "?realtime=0"}`, { cache: "no-store" });
      if (res.status === 401 || res.status === 404) {
        setSignedOut(true);
        return;
      }
      if (!res.ok) return;
      const body = (await res.json()) as RunBody;
      if (adoptToken && body.realtime) setRt(body.realtime);
      setError(body.error ?? null);
      setStatus(body.status);
      if (body.status === "succeeded") router.refresh();
    } catch {
      // Transient network error: the next poll tries again.
    }
  }, [runId, router]);

  // Realtime run ended (any terminal status): look at the DB once and act on it.
  const rtTerminal = run !== undefined && TERMINAL_RUN_STATUSES.has(run.status);
  useEffect(() => {
    if (!rtTerminal || finished || settling.current) return;
    settling.current = true;
    setRtDone(true);
    void syncFromDb();
  }, [rtTerminal, finished, syncFromDb]);

  // Fallback polling: no token yet (e.g. queued under the cap), a broken subscription (until a fresh
  // token's subscription delivers data), or a Trigger run that ended while the HUI run has not.
  // Both timers pause while the tab is hidden; coming back checks once straight away (below).
  const visible = usePageVisible();
  const polling = !finished && !signedOut && (rt === null || degraded || rtDone);
  useEffect(() => {
    if (!polling || !visible) return;
    const poll = setInterval(() => void syncFromDb(), POLL_MS);
    return () => clearInterval(poll);
  }, [polling, visible, syncFromDb]);

  // While realtime looks healthy, still ask the DB now and then: a subscription that stalls silently
  // (no error, no terminal status; the hook exposes no such signal) would otherwise leave the page
  // on "Auditing" after the run has finished.
  const checking = !finished && !signedOut && !polling;
  useEffect(() => {
    if (!checking || !visible) return;
    const check = setInterval(() => void syncFromDb(false), CHECK_MS);
    return () => clearInterval(check);
  }, [checking, visible, syncFromDb]);

  // Back from a hidden tab: the run may have finished meanwhile, so look once now.
  useEffect(() => {
    if (finished || signedOut) return;
    const onChange = () => {
      if (document.visibilityState !== "hidden") void syncFromDb(polling);
    };
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, [finished, signedOut, polling, syncFromDb]);

  if (status === "failed") {
    return (
      <div role="alert" className="rounded-3xl border border-rose-400/25 bg-rose-400/[0.06] p-6 sm:p-8">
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
          <Link href="/dashboard" className="mt-5 inline-block text-sm font-medium underline underline-offset-4">Back to HUI</Link>
        )}
      </div>
    );
  }

  if (status === "skipped") {
    return (
      <div role="status" className="rounded-3xl border bg-card p-6 sm:p-8">
        <h1 className="font-heading text-2xl font-semibold break-all">HUI skipped this audit of {domain}</h1>
        {error ? <p className="mt-3 text-sm">{error}</p> : null}
        <p className="mt-3 text-sm">Nothing was spent on your AI key.</p>
        <p className="mt-5 flex flex-wrap gap-4 text-sm font-medium">
          <Link href={plansHref} className="underline underline-offset-4">{PLAN_LINK_LABEL.see}</Link>
          <Link href="/dashboard" className="underline underline-offset-4">Back to HUI</Link>
        </p>
      </div>
    );
  }

  if (status === "succeeded") {
    return <p role="status" className="text-muted-foreground">Your report is ready. Loading it now.</p>;
  }

  const reported = run?.metadata?.stage;
  // Realtime may know the run started before the DB row says so.
  const started = run?.status === "EXECUTING" || run?.status === "DEQUEUED" || typeof reported === "string";
  const queued = status === "queued" && !started;
  // No metadata yet means no current marker: never invent progress.
  const current = typeof reported === "string" ? STAGES.findIndex(([key]) => key === reported) : -1;
  return (
    <div>
      {rt ? (
        <RealtimeSubscriber key={rt.token} rt={rt} enabled={!finished && !signedOut && !rtDone} onUpdate={onUpdate} />
      ) : null}
      <h1 className="font-heading text-3xl font-semibold break-all">{queued ? "Your audit is waiting its turn" : `Auditing ${domain}`}</h1>
      {queued ? (
        <p role="status" className="mt-3 rounded-2xl border border-amber-400/25 bg-amber-400/10 px-4 py-3 text-sm text-amber-200">
          High demand: we&apos;ll email you when it&apos;s ready. You can close this page.
        </p>
      ) : (
        <p role="status" className="mt-3 text-muted-foreground">
          This usually takes a few minutes. This page updates by itself.
        </p>
      )}
      {signedOut ? (
        <p role="status" className="mt-3 text-sm">
          <Link href={`/sign-in?next=${encodeURIComponent(`/audits/${runId}`)}`} className="font-medium underline underline-offset-4">
            Sign in again to see this audit
          </Link>
          .
        </p>
      ) : null}
      <p data-testid="stage-announcer" aria-live="polite" className="sr-only">
        {current >= 0 ? `Now: ${STAGES[current]![1]}` : ""}
      </p>
      {queued ? null : (
        <div className="mt-8">
          <AuditScan domain={domain} showPlan={false} />
        </div>
      )}
      <ol className="mt-8 space-y-3">
        {STAGES.map(([key, name, body], i) => {
          const state = current < 0 ? "todo" : i < current ? "done" : i === current ? "current" : "todo";
          return (
            <li key={key} data-state={state} aria-current={state === "current" ? "step" : undefined} className="flex gap-3">
              <span
                aria-hidden
                className={`mt-2 size-2 shrink-0 rounded-full ${state === "todo" ? "bg-border" : state === "done" ? "bg-foreground/60" : "bg-cta"}`}
              />
              <div className={state === "todo" ? "text-muted-foreground" : ""}>
                <p className={state === "current" ? "font-semibold" : "font-medium"}>
                  {name}
                  {state === "done" ? <span className="sr-only"> (done)</span> : null}
                </p>
                <p className="text-sm text-muted-foreground">{body}</p>
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
