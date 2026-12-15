# Article topics with search-intent tags: design

Date: 2026-12-14. Status: ready for Edmond's approval (builder check done).
Parent design: `docs/superpowers/specs/2026-12-11-mvp-design.md` §9 (Articles), "Topic suggestions without GSC".

## Intent and the why

HUI's article engine needs a list of topics to write from. The MVP design already says that after the first audit, an AI step suggests 15–25 topics from the site's own content, and that a suggestion joins the topic list only once the owner accepts it (the guard against Google's scaled-content-abuse policy).

Edmond's addition: every topic is tagged with its search intent, one of **Informational, Navigational, Commercial, Transactional**. The tag tells the owner what kind of page the topic should become (a guide, a brand/landing page, a comparison or review, a product or signup page) and later tells the article writer which shape to write.

AnswerThePublic was considered as a source and dropped (Edmond, 2026-12-14). The sources are the site's crawl and, when connected, its Search Console queries.

## Goals

- Each paid site gets a topic list on its Articles tab.
- HUI suggests topics automatically after the site's first successful audit, and on demand ("Suggest more").
- Every topic has exactly one intent tag. The AI proposes it; the owner can change it.
- The owner accepts or rejects each suggestion, and can add their own topics by hand (tagged by the owner).
- The list can be filtered by intent and status.

## Non-goals (this piece)

- Writing, editing or publishing articles. Drafting is the next piece and will read accepted topics from this table.
- Keyword volume or difficulty numbers (no paid keyword data, per MVP non-goal 3).
- AnswerThePublic or any other third-party question source.
- Onboarding seed keywords (MVP §9). Left for later (Edmond, 2026-12-14): the push is for owners to connect Search Console, which gives better inputs than seeds.
- Generating topics in the daily loop. The daily loop's "content gaps" step may later feed this table; not now.

## Anti-goals

- Topics reach the accepted list without a person choosing them.
- Spending on the customer's key without a cap, or using HUI's own key.
- Re-suggesting topics the owner already rejected, or near-duplicates of existing pages or topics.
- Logging prompts, page text or search queries (same rule as the proposal runs).

## Constraints from the existing code

- Every AI call goes through `runAiStep` (`src/lib/ai/run-ai-step.ts`) against a run's `TokenBudget`, on the owner's key loaded via `loadProviderConfig`, with the monthly-cap check done the way `createAiProposer` does it (`monthlyTokensCommitted`).
- Background work runs as Trigger.dev tasks with a `runs` row (see `src/trigger/propose-changes.ts`). `RunType` gains `"topics"`.
- The Articles tab is a `GatedTab` (paid only) at `src/app/sites/[siteId]/articles/page.tsx`, currently a "Coming next" placeholder.
- Schema in `src/lib/db/schema.ts` (Drizzle); migrations in `drizzle/`.
- AI output is untrusted: plain-text fields pass `sanitizePlainText` and length limits; an invalid value drops only itself.

## Approaches considered

1. **A separate "topics" background job and its own `article_topics` table. Chosen by Edmond.** Reuses the run/budget/AI-step machinery; topics are their own thing with their own lifecycle.
2. Topics as `new_article` items in the change queue. Rejected: the queue is for changes applied to a live page; "approve" would mean something different for a topic.
3. Generate from a server action on click. Rejected: a 15–25-topic call can exceed the request time limit and would bypass the run token budget.

## Design

### Data

New table `article_topics`:

| column | notes |
|---|---|
| `id` uuid pk | |
| `site_id` uuid → sites | |
| `title` text | working article title, ≤ 120 chars |
| `target_query` text | the search query it aims at, ≤ 100 chars, lowercased |
| `query_key` text | normalized `target_query` (lowercase, collapsed whitespace, stripped punctuation) for dedupe |
| `intent` text | `informational` \| `navigational` \| `commercial` \| `transactional` |
| `reason` text | why this topic, ≤ 300 chars (AI-written or empty for manual) |
| `source` text | `ai` \| `manual` |
| `status` text | `suggested` \| `accepted` \| `rejected` |
| `source_run_id` uuid → runs, nullable | the topics run that suggested it |
| `intent_edited` boolean default false | owner changed the AI's tag |
| `decided_at`, `created_at`, `updated_at` | |

Unique index on `(site_id, query_key)`: one topic per query per site, whatever its status. This is what stops rejected topics from coming back.

`RunType` adds `"topics"`.

### The topics run

Trigger task `suggest-topics` (payload `{ siteId, reason: "auto" | "manual" }`), queue concurrency 5, budget `TOPICS_TOKEN_BUDGET` (proposal: 40,000 tokens), creates its own `runs` row like `propose-changes`.

1. Skip with outcome `no_key` / `over_cap` the same way the proposer does.
2. Build context, capped:
   - site URL, and from the latest succeeded audit's page snapshots: up to 40 pages' URL, title and H1 (what the site already covers);
   - when GSC is connected: up to 50 queries from the current `gsc_windows` row with impressions, sorted by impressions, that have no page ranking in the top 10 or whose page is weak;
   - every existing topic's target query (all statuses), so the model avoids them.
3. One `runAiStep` on the owner's default model, schema: array of 15–25 `{ title, targetQuery, intent, reason }`, `intent` a zod enum of the four values.
4. Validate each: sanitize, length limits, non-empty, compute `query_key`; drop any whose `query_key` already exists for the site or matches an existing page's title/H1 closely (normalized equality). Insert survivors as `suggested`, `source = ai` (`ON CONFLICT DO NOTHING`).
5. Finish the run; `run_steps` records usage as elsewhere.

Prompt guidance includes plain definitions of the four intents with an example each, and the rule that topics must fit the site's business and not duplicate existing pages.

**When it runs:**
- Automatically, until it has worked once *(builder's call, shown to Edmond)*: in `proposeAfterRun` (`src/lib/queue/enqueue.ts`), which already fires after every succeeded paid/beta audit and daily run, also check whether the site has a succeeded `topics` run. If it has none and the account has a key, enqueue `suggest-topics` with reason `auto`. The durable "once" record is that succeeded run, not the Trigger.dev idempotency key (those expire). A run that ends `no_key` or `over_cap` is not a success, so the next run tries again. Sites already paying when this ships get topics after their next daily run; no backfill job is needed. Free audits never trigger it (they run on HUI's key).
- On demand from the Articles tab, "Suggest more topics". Disabled while a topics run for the site is queued or running. Rate limit: at most 3 on-demand runs per site per day.
- Either way the `runs` row is reserved `queued` at enqueue time (`reserveTopicsRun`) and the task adopts it (`payload.runId`); a partial unique index (`runs_topics_one_active_uq`) allows one queued/running topics run per site, so double clicks and overlapping automatic triggers reserve once. A failed hand-off fails the reserved row; the reaper fails a queued row whose Trigger run never started.

### Owner actions (server actions, ownership re-checked)

- Accept / reject a suggested topic (also: move an accepted topic back to rejected, and a rejected one back to suggested).
- Change the intent tag (sets `intent_edited`).
- Add a topic by hand: title, target query, intent (required). Goes in as `accepted`, `source = manual`. If the query already exists for the site in any status, the existing row is moved to `accepted` with the owner's title and intent instead of erroring *(builder's call)*.
- Delete is not offered; reject is the "remove".

### Articles tab

Replaces the placeholder:

```
Articles
Topics                                [Suggest more topics]  [+ Add topic]
Filter: [All intents ▾] [Suggested | Accepted | Rejected]

● How long does cold brew last?          Informational ▾
  "cold brew shelf life"  ·  Your site has no page on storage; 1.2k impressions.
                                                  [Accept] [Reject]
● Best burr grinder under $100           Commercial ▾
  ...
```

- Default view: Suggested first, then Accepted.
- Intent shows as a small colored badge with a select to change it; each of the four has a one-line hint on hover/tap.
- When Search Console isn't connected, a one-line nudge above the list: "Connect Search Console for topics based on what people already search to find you", linking to Settings.
- Empty states: no key ("Add your AI key in Settings to get topic suggestions"), run in progress (reuse `RunInProgress` / `AutoRefresh`), no topics yet with a "Suggest topics" button.

## Left to the builder

- Exact budget number, prompt wording, badge colors (follow existing components).
- How "weak page" is measured for GSC queries (position > 10 is a fine start).
- Test layout, following `tests/` conventions; tests for validation/dedupe, the run's no_key/over_cap paths, and the server actions' ownership checks.
