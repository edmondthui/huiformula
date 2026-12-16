"use client";

import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { estimateLine } from "@/components/site/propose-button";
import { runFullAudit } from "@/app/(app)/sites/[siteId]/loop/audit-actions";
import { HOUSE_OVER_CAP_AUDIT_MESSAGE, NO_KEY_AUDIT_MESSAGE, OVER_CAP_AUDIT_MESSAGE } from "@/lib/audit/paid-copy";
import type { FullAuditState } from "@/lib/dashboard/full-audit";


/** "Run a full audit" on the owner's key, with a confirm step that shows the estimate first. */
export function FullAuditButton({ siteId, state }: { siteId: string; state: FullAuditState }) {
  const [confirming, setConfirming] = useState(false);
  if (!state.hasKey) {
    return (
      <p className="text-sm text-fog-400">
        {NO_KEY_AUDIT_MESSAGE}{" "}
        <Link href="/account/ai" className="font-medium text-accent-400 underline-offset-4 hover:underline">
          Add a key
        </Link>
      </p>
    );
  }
  if (state.inProgress) {
    return (
      <p className="text-sm text-fog-400">
        An audit of this site is running.{" "}
        <Link href={`/sites/${siteId}/audits/${state.inProgress.runId}`} className="font-medium text-accent-400 underline-offset-4 hover:underline">
          See progress
        </Link>
      </p>
    );
  }
  if (state.overCap && state.houseKey) {
    return (
      <p className="text-sm text-fog-400">
        {HOUSE_OVER_CAP_AUDIT_MESSAGE}{" "}
        <Link href="/account/ai" className="font-medium text-accent-400 underline-offset-4 hover:underline">
          Add a key
        </Link>
      </p>
    );
  }
  if (state.overCap) return <p className="text-sm text-fog-400">{OVER_CAP_AUDIT_MESSAGE}</p>;
  if (!confirming) {
    return (
      <Button type="button" size="sm" variant="outline" onClick={() => setConfirming(true)}>
        Run a full audit
      </Button>
    );
  }
  return (
    <div className="space-y-3 rounded-xl border border-accent-500/25 bg-ink-950/60 px-4 py-3 text-sm text-fog-200">
      <p>Crawls up to 100 pages and has AI review a sample of them. {estimateLine(state)}</p>
      <div className="flex flex-wrap gap-2">
        <form action={runFullAudit.bind(null, siteId)}>
          <Button type="submit" size="sm">
            Start
          </Button>
        </form>
        <Button type="button" size="sm" variant="ghost" onClick={() => setConfirming(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
