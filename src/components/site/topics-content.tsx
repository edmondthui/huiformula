import { Lightbulb, Sparkles } from "lucide-react";
import Link from "next/link";
import { EmptyState, INPUT, Notice, PANEL, SELECT, TEXT_LINK } from "@/components/app/ui";
import { Button } from "@/components/ui/button";
import { AutoRefresh } from "@/components/site/auto-refresh";
import { Spinner } from "@/components/site/run-now-button";
import { IMPROVE_NOT_YET_COPY } from "@/lib/articles/copy";
import { articleCapCopy, PAGE_TAKEN_COPY, PROMOTED_IMPROVE_COPY } from "@/lib/topics/copy";
import { PLAN_PICKER_PATH } from "@/lib/billing/plan-links";
import { getShopifyAccountPlan } from "@/lib/billing/shopify-account-plan";
import { requireSiteContext } from "@/lib/dashboard/site-context";
import { TopicRow } from "@/components/site/topic-row";
import { addTopic, suggestMore } from "@/app/(app)/sites/[siteId]/articles/actions";
import { loadTopicsView, parseSuggestingSince, parseTopicFilters, parseTopicLimit, TOPIC_PAGE, TOPIC_PAGE_MAX, topicsRunFinishedSince, type TopicFilters, type TopicsView } from "@/lib/dashboard/topics";
import { db } from "@/lib/db/client";
import { INTENT_HINTS, INTENT_LABELS, INTENTS, TOPIC_KINDS, TOPIC_KIND_LABELS, TOPIC_LIMITS, TOPIC_STATUSES, type TopicStatus } from "@/lib/topics/types";

type Query = { [key: string]: string | string[] | undefined };

export const GSC_NUDGE_COPY = "Connect Search Console for topics based on what people already search to find you.";
export const NO_KEY_COPY = "Add your AI key in Settings to get topic suggestions.";
export const EMPTY_COPY = "No topics yet.";

/** One plain message per `?q=` result code from the articles actions. */
const FLASH: Record<string, { text: string; error?: boolean }> = {
  suggesting: { text: "Suggesting topics now." },
  running: { text: "Topics are already being suggested." },
  limit: { text: "You can ask for new topics 3 times a day. Try again tomorrow.", error: true },
  paused: { text: "This site is paused, so HUI isn't suggesting topics for it.", error: true },
  not_started: { text: "That didn't start. Try again.", error: true },
  added: { text: "Topic added." },
  promoted: { text: "That topic already existed. It's now accepted with your changes." },
  promoted_improve: { text: PROMOTED_IMPROVE_COPY },
  page_taken: { text: PAGE_TAKEN_COPY, error: true },
  invalid: { text: "Give the topic a title and a search query.", error: true },
  too_long: { text: "Keep the title under 120 characters and the query under 100.", error: true },
  accepted: { text: "Topic accepted." },
  rejected: { text: "Topic rejected." },
  restored: { text: "Topic moved back to suggestions." },
  intent: { text: "Intent updated." },
  no_key: { text: NO_KEY_COPY, error: true },
  article_cap: { text: articleCapCopy(false), error: true },
  improve: { text: IMPROVE_NOT_YET_COPY, error: true },
  not_accepted: { text: "Accept the topic before writing an article for it.", error: true },
  article_discarded: { text: "Interview discarded. The topic is free for a new article." },
  article_rejected: { text: "Article rejected." },
};

const STATUS_LABEL: Record<TopicStatus, string> = { suggested: "Suggested", accepted: "Accepted", rejected: "Rejected" };

const CHIP =
  "inline-flex h-7 items-center rounded-full border px-3 text-xs font-medium tabular-nums transition-colors duration-150 border-ink-600 text-fog-400 hover:border-ink-500 hover:text-fog-100 aria-[current=page]:border-accent-500/30 aria-[current=page]:bg-accent-500/10 aria-[current=page]:text-accent-300";

function href(siteId: string, f: TopicFilters, limit?: number): string {
  const p = new URLSearchParams();
  if (f.intent) p.set("intent", f.intent);
  if (f.kind) p.set("kind", f.kind);
  if (f.status) p.set("status", f.status);
  if (limit !== undefined) p.set("limit", String(limit));
  const s = p.toString();
  return `/sites/${siteId}/articles${s ? `?${s}` : ""}`;
}

/** Rendered inside the Articles `GatedTab`, so only for a paid owner. */
export async function TopicsContent({ params, searchParams }: { params: Promise<{ siteId: string }>; searchParams: Promise<Query> }) {
  const [{ siteId }, query] = await Promise.all([params, searchParams]);
  const filters = parseTopicFilters(query);
  const limit = parseTopicLimit(query);
  // Just after "Suggest", before the task has written its run row: keep showing the run as under way
  // (and refreshing) until a topics run that started after the click has finished.
  const since = parseSuggestingSince(query);
  const [view, finished] = await Promise.all([loadTopicsView(db, siteId, filters, limit), since ? topicsRunFinishedSince(db, siteId, since) : true]);
  const q = typeof query.q === "string" ? query.q : undefined;
  // At the article limit: an account with a plan through Shopify upgrades in HUI's plan picker.
  let upgradeHref: string | null = null;
  if (q === "article_cap") {
    const { user } = await requireSiteContext(siteId, `/sites/${siteId}/articles`);
    if (await getShopifyAccountPlan(db, user.id)) upgradeHref = PLAN_PICKER_PATH;
  }
  return <TopicsBody siteId={siteId} filters={filters} limit={limit} view={view} handedOff={!finished} q={q} upgradeHref={upgradeHref} />;
}

function Filters({ siteId, filters, view }: { siteId: string; filters: TopicFilters; view: TopicsView }) {
  const { intent, kind, status } = filters;
  return (
    <div className="space-y-2.5">
      <nav aria-label="Filter by status" className="flex flex-wrap gap-2">
        <Link href={href(siteId, { intent, kind })} aria-current={!status ? "page" : undefined} className={CHIP}>
          Suggested and accepted ({view.counts.suggested + view.counts.accepted})
        </Link>
        {TOPIC_STATUSES.map((s) => (
          <Link key={s} href={href(siteId, { intent, kind, status: s })} aria-current={status === s ? "page" : undefined} className={CHIP}>
            {STATUS_LABEL[s]} ({view.counts[s]})
          </Link>
        ))}
      </nav>
      <nav aria-label="Filter by intent" className="flex flex-wrap gap-2">
        <Link href={href(siteId, { kind, status })} aria-current={!intent ? "page" : undefined} className={CHIP}>
          All intents
        </Link>
        {INTENTS.map((i) => (
          <Link key={i} href={href(siteId, { intent: i, kind, status })} aria-current={intent === i ? "page" : undefined} title={INTENT_HINTS[i]} className={CHIP}>
            {INTENT_LABELS[i]}
          </Link>
        ))}
      </nav>
      <nav aria-label="Filter by kind" className="flex flex-wrap gap-2">
        <Link href={href(siteId, { intent, status })} aria-current={!kind ? "page" : undefined} className={CHIP}>
          All kinds
        </Link>
        {TOPIC_KINDS.map((k) => (
          <Link key={k} href={href(siteId, { intent, kind: k, status })} aria-current={kind === k ? "page" : undefined} className={CHIP}>
            {TOPIC_KIND_LABELS[k]}
          </Link>
        ))}
      </nav>
    </div>
  );
}

function SuggestButton({ siteId, filters, label, disabled, variant = "outline" }: { siteId: string; filters: TopicFilters; label: string; disabled: boolean; variant?: "default" | "outline" }) {
  return (
    <form action={suggestMore.bind(null, siteId, filters)}>
      <Button type="submit" size="nav" variant={variant} disabled={disabled}>
        <Sparkles aria-hidden />
        {label}
      </Button>
    </form>
  );
}

const ADD_FORM_ID = "add-topic-form";

/**
 * "+ Add topic" toggle for the header row: a disclosure, so it works without client state. Its form is
 * `AddTopicForm`, placed below the header and shown by CSS while this disclosure is open.
 */
function AddTopicToggle() {
  return (
    <details className="[&_summary::-webkit-details-marker]:hidden">
      <summary
        aria-controls={ADD_FORM_ID}
        className="inline-flex h-9 cursor-pointer list-none items-center rounded-lg border border-ink-600 px-3 text-sm font-medium text-fog-200 transition-colors duration-150 hover:border-ink-500 hover:text-fog-100"
      >
        + Add topic
      </summary>
    </details>
  );
}

function AddTopicForm({ siteId, filters, limit }: { siteId: string; filters: TopicFilters; limit: number }) {
  return (
    <form
      id={ADD_FORM_ID}
      action={addTopic.bind(null, siteId)}
      className={`${PANEL} hidden gap-3 px-5 py-4 group-has-[details[open]]/topics:grid sm:grid-cols-[1fr_1fr_auto_auto] sm:items-end`}
    >
      {filters.intent ? <input type="hidden" name="filterIntent" value={filters.intent} /> : null}
      {filters.kind ? <input type="hidden" name="filterKind" value={filters.kind} /> : null}
      {filters.status ? <input type="hidden" name="filterStatus" value={filters.status} /> : null}
      {limit > TOPIC_PAGE ? <input type="hidden" name="filterLimit" value={limit} /> : null}
      <label className="grid gap-1 text-xs font-medium text-fog-400">
        Title
        <input name="title" required maxLength={TOPIC_LIMITS.title} className={INPUT} />
      </label>
      <label className="grid gap-1 text-xs font-medium text-fog-400">
        Target search query
        <input name="targetQuery" required maxLength={TOPIC_LIMITS.query} className={INPUT} />
      </label>
      <label className="grid gap-1 text-xs font-medium text-fog-400">
        Intent
        <select name="intent" required defaultValue="informational" className={SELECT}>
          {INTENTS.map((i) => (
            <option key={i} value={i} title={INTENT_HINTS[i]}>
              {INTENT_LABELS[i]}
            </option>
          ))}
        </select>
      </label>
      <Button type="submit" size="nav">
        Add topic
      </Button>
    </form>
  );
}

function SuggestingTopics() {
  return (
    <div role="status" className="flex items-start gap-3 rounded-xl border border-sky-400/20 bg-sky-400/[0.06] px-4 py-3 text-sm">
      <span className="mt-0.5 text-sky-300">
        <Spinner />
      </span>
      <div>
        <p className="font-medium text-fog-100">Suggesting topics…</p>
        <p className="text-fog-300">This usually takes under a minute. New topics appear here when it finishes.</p>
      </div>
      <AutoRefresh />
    </div>
  );
}

function TopicsBody({
  siteId,
  filters,
  limit,
  view,
  handedOff,
  q,
  upgradeHref,
}: {
  siteId: string;
  filters: TopicFilters;
  limit: number;
  view: TopicsView;
  handedOff: boolean;
  q: string | undefined;
  /** At the article limit, for a plan through Shopify: where the plan is upgraded. */
  upgradeHref: string | null;
}) {
  const flashed = q !== undefined && Object.hasOwn(FLASH, q) && !(q === "no_key" && !view.hasKey) ? FLASH[q] : null;
  const message = q === "article_cap" && upgradeHref ? { text: articleCapCopy(true), error: true } : flashed;
  // What row actions, Suggest and the add form hand back so the redirect keeps the page size.
  const actionFilters = limit > TOPIC_PAGE ? { ...filters, limit } : filters;
  const run = view.latestRun;
  const inFlight = run?.status === "queued" || run?.status === "running" || handedOff;
  // A run that failed for want of a key says the same thing as the no-key line: show it once.
  // While handed off, a failed latest run is an older one: its error no longer applies.
  const runError = !handedOff && run?.status === "failed" && run.error && !(run.error === NO_KEY_COPY && !view.hasKey) ? run.error : null;
  const total = view.counts.suggested + view.counts.accepted + view.counts.rejected;
  const filtered = Boolean(filters.intent || filters.kind || filters.status);

  return (
    <div className="space-y-5">
      {message ? (
        <Notice role={message.error ? "alert" : "status"} tone={message.error ? "danger" : "success"}>
          {message.text}
          {upgradeHref ? (
            <>
              {" "}
              <Link href={upgradeHref} className={TEXT_LINK}>Upgrade your plan</Link>
            </>
          ) : null}
        </Notice>
      ) : null}

      {!view.hasKey ? (
        <p className="rounded-xl border border-ink-700 bg-ink-900 px-4 py-3 text-sm text-fog-400">
          <Link href="/account/ai" className={TEXT_LINK}>
            {NO_KEY_COPY}
          </Link>
        </p>
      ) : null}

      {!view.gscConnected ? (
        <p className="rounded-xl border border-ink-700 bg-ink-900 px-4 py-3 text-sm text-fog-400">
          <Link href={`/sites/${siteId}/settings`} className={TEXT_LINK}>
            {GSC_NUDGE_COPY}
          </Link>
        </p>
      ) : null}

      {inFlight ? <SuggestingTopics /> : null}
      {runError ? (
        <Notice role="alert" tone="danger">
          {runError}
        </Notice>
      ) : null}

      <div className="group/topics space-y-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <h3 className="text-[15px] font-semibold tracking-[-0.01em]">Topics</h3>
          <div className="flex shrink-0 flex-wrap items-start gap-2">
            <SuggestButton siteId={siteId} filters={actionFilters} label="Suggest more topics" disabled={inFlight || !view.hasKey} />
            <AddTopicToggle />
          </div>
        </div>
        <AddTopicForm siteId={siteId} filters={filters} limit={limit} />
      </div>

      {total > 0 || filtered ? <Filters siteId={siteId} filters={filters} view={view} /> : null}

      {view.topics.length > 0 ? (
        <div className="space-y-3">
          <ul className={`${PANEL} divide-y divide-ink-700/80`}>
            {view.topics.map((t) => (
              <TopicRow key={t.id} siteId={siteId} topic={t} filters={actionFilters} />
            ))}
          </ul>
          {view.hasMore && limit < TOPIC_PAGE_MAX ? (
            <Link href={href(siteId, filters, limit + TOPIC_PAGE)} scroll={false} className={TEXT_LINK}>
              Show more topics
            </Link>
          ) : view.hasMore ? (
            <p className="text-sm text-fog-400">Showing the first {TOPIC_PAGE_MAX} topics. Use the filters to narrow the list.</p>
          ) : null}
        </div>
      ) : total === 0 && !filters.intent && !filters.kind ? (
        view.hasKey && !inFlight ? (
          <EmptyState icon={Lightbulb} title={EMPTY_COPY} action={<SuggestButton siteId={siteId} filters={actionFilters} label="Suggest topics" disabled={false} variant="default" />} />
        ) : null
      ) : (
        <EmptyState title={filtered ? "Nothing matches these filters." : "No suggested or accepted topics."} />
      )}
    </div>
  );
}
