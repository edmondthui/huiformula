"use client";

import { useTransition } from "react";
import { useFormStatus } from "react-dom";
import { Badge, SELECT, type Tone } from "@/components/app/ui";
import { Button } from "@/components/ui/button";
import { acceptTopic, changeIntent, rejectTopic, restoreTopic, type ArticleFilters } from "@/app/(app)/sites/[siteId]/articles/actions";
import type { TopicRowData } from "@/lib/dashboard/topics";
import { INTENT_HINTS, INTENT_LABELS, INTENTS, isIntent, type Intent, type TopicStatus } from "@/lib/topics/types";

/** One color per intent (the app's badge tones: info, neutral, warning, success), so the four read apart at a glance. */
const INTENT_CLASS: Record<Intent, string> = {
  informational: "border-sky-400/25 bg-sky-400/10 text-sky-300",
  navigational: "border-ink-600 bg-ink-800 text-fog-300",
  commercial: "border-amber-400/25 bg-amber-400/10 text-amber-300",
  transactional: "border-emerald-400/25 bg-emerald-400/10 text-emerald-300",
};

const STATUS_BADGE: Record<TopicStatus, { label: string; tone: Tone }> = {
  suggested: { label: "Suggested", tone: "accent" },
  accepted: { label: "Accepted", tone: "success" },
  rejected: { label: "Rejected", tone: "neutral" },
};

function SubmitButton({ children, variant }: { children: string; variant: "default" | "outline" | "destructive" }) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" size="sm" variant={variant} disabled={pending}>
      {children}
    </Button>
  );
}

function ActionButton({ action, children, variant = "outline" }: { action: () => Promise<void>; children: string; variant?: "default" | "outline" | "destructive" }) {
  return (
    <form action={action}>
      <SubmitButton variant={variant}>{children}</SubmitButton>
    </form>
  );
}

/** The intent tag as a colored select: changing it saves at once. The hint is the hover title and screen-reader text. */
function IntentSelect({ siteId, topic, filters }: { siteId: string; topic: TopicRowData; filters: ArticleFilters }) {
  const [pending, startTransition] = useTransition();
  const id = `intent-${topic.id}`;
  const hintId = `${id}-hint`;
  return (
    <span className="inline-flex items-center">
      <label htmlFor={id} className="sr-only">
        Intent
      </label>
      <select
        id={id}
        value={topic.intent}
        title={INTENT_HINTS[topic.intent]}
        aria-describedby={hintId}
        disabled={pending}
        onChange={(e) => {
          const next = e.target.value;
          if (!isIntent(next) || next === topic.intent) return;
          startTransition(() => changeIntent(siteId, topic.id, next, filters));
        }}
        className={`${SELECT} h-7 cursor-pointer rounded-full px-2.5 text-xs font-medium disabled:opacity-60 ${INTENT_CLASS[topic.intent]}`}
      >
        {INTENTS.map((i) => (
          <option key={i} value={i} title={INTENT_HINTS[i]}>
            {INTENT_LABELS[i]}
          </option>
        ))}
      </select>
      <span id={hintId} className="sr-only">
        {INTENT_HINTS[topic.intent]}
      </span>
    </span>
  );
}

export function TopicRow({ siteId, topic, filters }: { siteId: string; topic: TopicRowData; filters: ArticleFilters }) {
  const { status } = topic;
  const badge = STATUS_BADGE[status];
  return (
    <li className="space-y-3 px-5 py-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <h4 className="text-[15px] font-semibold text-fog-100 break-words">{topic.title}</h4>
          <p className="font-mono text-xs break-words text-fog-300">{`“${topic.targetQuery}”`}</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <IntentSelect siteId={siteId} topic={topic} filters={filters} />
          <Badge tone={badge.tone} dot>
            {badge.label}
          </Badge>
        </div>
      </div>
      {topic.reason ? (
        <p className="text-sm text-fog-400">{topic.reason}</p>
      ) : topic.source === "manual" ? (
        <p className="text-sm text-fog-500">Added by you</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {status === "suggested" ? (
          <ActionButton action={acceptTopic.bind(null, siteId, topic.id, filters)} variant="default">
            Accept
          </ActionButton>
        ) : null}
        {status === "suggested" || status === "accepted" ? (
          <ActionButton action={rejectTopic.bind(null, siteId, topic.id, filters)}>Reject</ActionButton>
        ) : null}
        {status === "rejected" ? <ActionButton action={restoreTopic.bind(null, siteId, topic.id, filters)}>Restore</ActionButton> : null}
      </div>
    </li>
  );
}
