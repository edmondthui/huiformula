"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { proposeNow } from "@/app/sites/[siteId]/queue/actions";
import type { ProposeState } from "@/lib/dashboard/queue";
import { NO_AI_WORK } from "@/lib/queue/copy";

/** `About N tokens on your key (estimated $X)`, or `(estimated under $0.01)`; without a known price, tokens only; nothing for the AI: says so. */
export function estimateLine(state: Pick<ProposeState, "tokens" | "costUsd">): string | null {
  if (state.tokens === null) return null;
  if (state.tokens === 0) return NO_AI_WORK;
  const tokens = `About ${state.tokens.toLocaleString("en-US")} tokens on your key`;
  if (state.costUsd === null) return `${tokens}. Cost estimate unavailable.`;
  const cost = state.costUsd < 0.01 ? "under $0.01" : `$${state.costUsd.toFixed(2)}`;
  return `${tokens} (estimated ${cost})`;
}

/** "Propose fixes now" with a confirm step that says what it costs on the owner's key (Ruling P3). */
export function ProposeButton({ siteId, state }: { siteId: string; state: ProposeState }) {
  const [confirming, setConfirming] = useState(false);
  if (!state.hasSource) {
    return <p className="text-sm text-muted-foreground">HUI can propose fixes after your first daily check or audit.</p>;
  }
  if (state.recent) {
    return <p className="text-sm text-muted-foreground">HUI proposed fixes less than an hour ago. You can ask again later.</p>;
  }
  if (!confirming) {
    return (
      <Button type="button" size="sm" variant="outline" onClick={() => setConfirming(true)}>
        Propose fixes now
      </Button>
    );
  }
  const line = estimateLine(state);
  return (
    <div className="space-y-2 rounded-xl border bg-card px-5 py-4 text-sm">
      <p>{state.hasKey ? line : "No AI key, so HUI proposes only the fixes that need no AI."}</p>
      <div className="flex flex-wrap gap-2">
        <form action={proposeNow.bind(null, siteId)}>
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
