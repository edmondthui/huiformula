"use client";

import Link from "next/link";
import { useState, useSyncExternalStore } from "react";
import { useFormStatus } from "react-dom";
import { Badge, SELECT, type Tone } from "@/components/app/ui";
import { Button } from "@/components/ui/button";
import { ARTICLE_STATUS_BADGE } from "@/components/site/article-status";
import { INTENT_CLASS } from "@/components/site/intent-badge";
import { DISCARD_CONFIRM, IMPROVE_NOT_YET_COPY } from "@/lib/articles/copy";
import { cn } from "@/lib/utils";
import { acceptTopic, changeIntentForm, rejectTopic, restoreTopic, writeArticleAction, type ArticleFilters } from "@/app/(app)/sites/[siteId]/articles/actions";
import { discard } from "@/app/(app)/sites/[siteId]/articles/[articleId]/actions";
import type { TopicRowData } from "@/lib/dashboard/topics";
import { INTENT_HINTS, INTENT_LABELS, INTENTS, isIntent, TOPIC_KIND_LABELS, type Intent, type TopicStatus } from "@/lib/topics/types";

const STATUS_BADGE: Record<TopicStatus, { label: string; tone: Tone }> = {
  suggested: { label: "Suggested", tone: "accent" },
  accepted: { label: "Accepted", tone: "success" },
  rejected: { label: "Rejected", tone: "neutral" },
};

function SubmitButton({ children, label, variant }: { children: string; label: string; variant: "default" | "outline" | "destructive" }) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" size="sm" variant={variant} disabled={pending} aria-label={label}>
      {children}
    </Button>
  );
}

/** A one-button form. `label` is the accessible name (visible text plus the topic title, so rows read apart). */
function ActionButton({ action, children, label, variant = "outline" }: { action: () => Promise<void>; children: string; label: string; variant?: "default" | "outline" | "destructive" }) {
  return (
    <form action={action}>
      <SubmitButton variant={variant} label={label}>
        {children}
      </SubmitButton>
    </form>
  );
}

/**
 * The intent tag as a colored select. Choosing a value only previews it; a Save button (shown while the
 * choice differs from the stored intent) saves it, so moving through options never submits by itself.
 * The hint is the hover title and screen-reader text. Works without JavaScript: the form posts the select's `intent`
 * to `changeIntentForm`, and Save is always in the server HTML; once hydrated it is hidden while the value is unchanged.
 */
const noop = () => () => {};
const useHydrated = () => useSyncExternalStore(noop, () => true, () => false);

function IntentSelect({ siteId, topic, filters }: { siteId: string; topic: TopicRowData; filters: ArticleFilters }) {
  const [value, setValue] = useState<Intent>(topic.intent);
  const mounted = useHydrated();
  const id = `intent-${topic.id}`;
  const hintId = `${id}-hint`;
  return (
    <form action={changeIntentForm.bind(null, siteId, topic.id, filters)} className="inline-flex items-center gap-2">
      <label htmlFor={id} className="sr-only">
        {`Intent for "${topic.title}"`}
      </label>
      <select
        id={id}
        name="intent"
        value={value}
        title={INTENT_HINTS[value]}
        aria-describedby={hintId}
        onChange={(e) => {
          if (isIntent(e.target.value)) setValue(e.target.value);
        }}
        className={cn(SELECT, "h-7 cursor-pointer rounded-full px-2.5 text-xs font-medium disabled:opacity-60", INTENT_CLASS[value])}
      >
        {INTENTS.map((i) => (
          <option key={i} value={i} title={INTENT_HINTS[i]}>
            {INTENT_LABELS[i]}
          </option>
        ))}
      </select>
      <span id={hintId} className="sr-only">
        {INTENT_HINTS[value]}
      </span>
      {!mounted || value !== topic.intent ? (
        <SubmitButton variant="default" label={`Save intent for "${topic.title}"`}>
          Save
        </SubmitButton>
      ) : null}
    </form>
  );
}

function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname || "/";
  } catch {
    return url;
  }
}

function PageLink({ url }: { url: string }) {
  let safe = false;
  try {
    const { protocol } = new URL(url);
    safe = protocol === "http:" || protocol === "https:";
  } catch {
    /* not a URL: plain text */
  }
  if (!safe) return <span className="font-mono text-fog-200">{pathOf(url)}</span>;
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className="font-mono text-fog-200 underline decoration-ink-500 underline-offset-2 hover:text-accent-400">
      {pathOf(url)}
    </a>
  );
}

export function TopicRow({ siteId, topic, filters }: { siteId: string; topic: TopicRowData; filters: ArticleFilters }) {
  const { status, article } = topic;
  const badge = STATUS_BADGE[status];
  return (
    <li className="space-y-3 px-5 py-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <h4 className="text-[15px] font-semibold text-fog-100 break-words">{topic.title}</h4>
          <p className="font-mono text-xs break-words text-fog-300">{`“${topic.targetQuery}”`}</p>
          {topic.targetUrl ? (
            <p className="text-xs break-words text-fog-400">
              Improves <PageLink url={topic.targetUrl} />
              {topic.position !== null ? ` · ranks #${Math.round(topic.position)}` : null}
            </p>
          ) : topic.supportsUrl ? (
            <p className="text-xs break-words text-fog-400">
              Supports <PageLink url={topic.supportsUrl} />
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Badge tone={topic.kind === "improve" ? "warning" : "neutral"}>{TOPIC_KIND_LABELS[topic.kind]}</Badge>
          <IntentSelect key={topic.intent} siteId={siteId} topic={topic} filters={filters} />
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
          <ActionButton action={acceptTopic.bind(null, siteId, topic.id, filters)} label={`Accept "${topic.title}"`} variant="default">
            Accept
          </ActionButton>
        ) : null}
        {status === "accepted" && !article && topic.kind === "improve" ? <p className="text-sm text-fog-500">{IMPROVE_NOT_YET_COPY}</p> : null}
        {status === "accepted" && !article && topic.kind !== "improve" ? (
          <ActionButton action={writeArticleAction.bind(null, siteId, topic.id, filters)} label={`Write article for "${topic.title}"`} variant="default">
            Write article
          </ActionButton>
        ) : null}
        {article ? (
          <>
            <Badge tone={ARTICLE_STATUS_BADGE[article.status].tone}>{ARTICLE_STATUS_BADGE[article.status].label}</Badge>
            <Link
              href={`/sites/${siteId}/articles/${article.id}`}
              aria-label={`Open the article for "${topic.title}"`}
              className="inline-flex h-7 items-center rounded-full border border-ink-600 px-3 text-[0.8rem] font-medium text-fog-300 transition-colors duration-150 hover:border-accent-500/40 hover:text-accent-400"
            >
              Open
            </Link>
            {article.status === "interviewing" ? (
              <form
                action={discard.bind(null, siteId, article.id)}
                onSubmit={(e) => {
                  if (!window.confirm(DISCARD_CONFIRM)) e.preventDefault();
                }}
              >
                <SubmitButton variant="outline" label={`Discard the interview for "${topic.title}"`}>
                  Discard
                </SubmitButton>
              </form>
            ) : null}
          </>
        ) : null}
        {(status === "suggested" || status === "accepted") && !article ? (
          <ActionButton action={rejectTopic.bind(null, siteId, topic.id, filters)} label={`Reject "${topic.title}"`}>
            Reject
          </ActionButton>
        ) : null}
        {status === "rejected" ? <ActionButton action={restoreTopic.bind(null, siteId, topic.id, filters)} label={`Restore "${topic.title}"`}>
            Restore
          </ActionButton> : null}
      </div>
    </li>
  );
}
