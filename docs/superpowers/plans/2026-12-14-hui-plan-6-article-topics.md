# Article Topics with Intent Tags Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each paid site gets an AI-suggested, intent-tagged article topic list on its Articles tab that the owner accepts, rejects, retags and adds to.

**Architecture:** A new `article_topics` table and a `suggest-topics` Trigger.dev task that creates a `runs` row of type `topics`, builds a capped context from the latest crawl and Search Console, makes one `runAiStep` call on the owner's key, and inserts validated, de-duplicated suggestions. It is enqueued automatically after succeeded paid audits/daily runs until one topics run has succeeded, and on demand from the tab. Server actions handle the owner's decisions; the Articles tab renders the list.

**Tech Stack:** Next.js 16 (App Router, server actions — read `node_modules/next/dist/docs/` before writing page/action code), Drizzle + Postgres (PGlite in tests), Trigger.dev v4, AI SDK 7 (`generateText` + `Output.object` via `runAiStep`), zod, Vitest + Testing Library.

**Spec:** `docs/superpowers/specs/2026-12-14-article-topics-intent-design.md`

## Global Constraints

- Intents, exactly: `informational`, `navigational`, `commercial`, `transactional`; labels "Informational", "Navigational", "Commercial", "Transactional".
- Statuses: `suggested`, `accepted`, `rejected`. Sources: `ai`, `manual`.
- Limits: title ≤ 120 chars, target query ≤ 100 chars (stored lowercased), reason ≤ 300 chars. AI returns 15–25 topics.
- One topic per `(site_id, query_key)` across all statuses; rejected topics never come back from AI.
- Every AI call goes through `runAiStep` on the owner's key only (`loadProviderConfig(db, accountId, "default")`); never HUI's key. Topics runs use `mode: "paid"` so `monthlyTokensUsed` counts them.
- `TOPICS_TOKEN_BUDGET = 40_000`. Cap check: `cap !== null && monthlyTokensCommitted(db, accountId, now, { excludeRunId }) + TOPICS_TOKEN_BUDGET > cap` → `over_cap`.
- Context caps: 40 pages (URL, title, first H1) from the latest succeeded audit or daily run's `page_snapshots`; 50 GSC queries.
- On-demand: at most 3 `topics` runs per site in the last 24 h; refused while one is `queued`/`running`.
- Logs carry error names only: never prompts, page text, keys or search queries.
- Paused sites (`sites.paused_at` set) get no topics runs (automatic or on demand); decisions on existing topics stay open.
- Seed keywords and AnswerThePublic are out of scope.

## Review Focus

1. **AI returns the same query twice in one batch, or a query differing only in case/punctuation from an existing topic** → one row only; pinned in Task 2 (`dedupes within a batch and against existing keys`).
2. **Non-English topics** (e.g. "café frío receta", "コーヒー 保存") → `queryKey` keeps Unicode letters/digits, so they aren't collapsed to empty and dropped; pinned in Task 1.
3. **Site whose latest run has no snapshots and no GSC** → the run still asks with the site URL only and succeeds; pinned in Task 2 (`works with no pages and no GSC`).
4. **Owner double-clicks "Suggest more"** → second click is refused while the first run is queued; pinned in Task 4 (`refuses while a topics run is in flight`).
5. **A topics run ending `no_key`/`over_cap` must not count as "has had topics"** → such runs end `failed` with a fixed user message, so the automatic trigger fires again after the next audit or daily run; pinned in Task 3 (`no_key run does not block the next automatic run`).

---

### Task 1: Schema, migration and topic primitives

**Files:**
- Modify: `src/lib/db/schema.ts` (`RunType` adds `"topics"`; new `articleTopics` table)
- Create: `drizzle/0012_article_topics.sql` + meta via `pnpm db:generate`
- Create: `src/lib/topics/types.ts`
- Test: `tests/lib/topics/types.test.ts`, `tests/lib/db/article-topics.test.ts`

**Interfaces:**
- Produces:
  - `export const INTENTS = ["informational","navigational","commercial","transactional"] as const; export type Intent = (typeof INTENTS)[number];`
  - `export const INTENT_LABELS: Record<Intent, string>`; `export const INTENT_HINTS: Record<Intent, string>` (one line each: Informational "Wants to learn or understand something — guides, how-tos.", Navigational "Looking for a specific brand, product or page.", Commercial "Comparing options before buying — reviews, 'best X', 'X vs Y'.", Transactional "Ready to act — buy, sign up, book, download.")
  - `export const TOPIC_STATUSES = ["suggested","accepted","rejected"] as const; export type TopicStatus`
  - `export const TOPIC_LIMITS = { title: 120, query: 100, reason: 300 } as const`
  - `export function queryKey(query: string): string` — NFKC, lowercase, replace every char not `\p{L}|\p{N}` with a space, collapse whitespace, trim.
  - `export function isIntent(v: unknown): v is Intent`
  - Table `articleTopics` (`article_topics`): `id`, `siteId` → sites, `title`, `targetQuery`, `queryKey`, `intent` (`$type<Intent>()`), `reason` (default `""`), `source` (`$type<"ai"|"manual">()`), `status` (`$type<TopicStatus>()`, default `"suggested"`), `sourceRunId` → runs nullable, `intentEdited` bool default false, `decidedAt` nullable, `createdAt`, `updatedAt`. `uniqueIndex("article_topics_site_query_uq").on(siteId, queryKey)`, `index("article_topics_site_status_idx").on(siteId, status)`.

- [ ] **Step 1: Write failing tests**

```ts
// tests/lib/topics/types.test.ts
expect(queryKey("  Best Burr-Grinder, under $100? ")).toBe("best burr grinder under 100");
expect(queryKey("Café frío: receta")).toBe("café frío receta");
expect(queryKey("コーヒー　保存")).toBe("コーヒー 保存");
expect(queryKey("!!!")).toBe("");
expect(isIntent("commercial")).toBe(true);
expect(isIntent("Commercial")).toBe(false);
```

```ts
// tests/lib/db/article-topics.test.ts — createTestDb(), insert a site, then:
// inserting two topics with the same siteId + queryKey throws (unique violation);
// same queryKey on a different site succeeds.
```

- [ ] **Step 2: Run** `pnpm vitest run tests/lib/topics/types.test.ts tests/lib/db/article-topics.test.ts` — Expected: FAIL (module/table missing).
- [ ] **Step 3: Implement** `types.ts`, the schema change, then `pnpm db:generate` and rename the generated SQL to `0012_article_topics.sql` (keep the journal entry in sync).
- [ ] **Step 4: Run** the same command — Expected: PASS. Run `pnpm typecheck` — Expected: no errors.
- [ ] **Step 5: Commit** `feat(topics): article_topics table and intent primitives`

---

### Task 2: Topic suggestion core

**Files:**
- Create: `src/lib/topics/prompts.ts`, `src/lib/topics/suggest.ts`
- Test: `tests/lib/topics/suggest.test.ts`

**Interfaces:**
- Consumes: Task 1 exports; `runAiStep`, `dbStepRecorder`, `fixedErrorRecorder` (`src/lib/ai/run-ai-step.ts`); `TokenBudget`; `monthlyTokensCommitted`; `sanitizePlainText` (`src/lib/connectors/sanitize.ts`); tables `runs`, `pageSnapshots`, `gscWindows`, `aiCredentials`, `auditReports` (for `businessType`).
- Produces:
  - `export const TOPICS_TOKEN_BUDGET = 40_000;`
  - `export type TopicsOutcome = "ran" | "no_key" | "over_cap" | "budget_hit" | "failed";`
  - `export interface TopicContext { siteUrl: string; businessType: string | null; pages: { url: string; title: string | null; h1: string | null }[]; queries: { query: string; impressions: number; position: number }[]; existingQueries: string[] }`
  - `export async function buildTopicContext(db: Db, siteId: string): Promise<TopicContext>` — pages from the latest `succeeded` run of type `audit` or `daily` for the site that has snapshots (cap 40, 2xx only); queries from `gsc_windows` `window = "current"`, aggregated per query (sum impressions, min position), keep `minPosition > 10`, sort by impressions desc, cap 50; `existingQueries` = all `article_topics.target_query` for the site.
  - `export const topicSchema` (zod): `{ topics: z.array(z.object({ title: z.string(), targetQuery: z.string(), intent: z.enum(INTENTS), reason: z.string() })).min(1).max(25) }`
  - `export function validateTopics(raw: z.infer<typeof topicSchema>["topics"], ctx: TopicContext): { title: string; targetQuery: string; queryKey: string; intent: Intent; reason: string }[]` — sanitize each text field with `sanitizePlainText`; drop if sanitizer changed the value, if empty, or over `TOPIC_LIMITS`; lowercase `targetQuery`; drop if `queryKey` is empty, already in `ctx.existingQueries` (by key), equals the key of any page's title or H1, or repeats an earlier item in the batch.
  - `export async function suggestTopics(db: Db, opts: { siteId: string; accountId: string; runId: string; budget: TokenBudget; model: LanguageModel | null; generate?: typeof generateText; now?: () => Date }): Promise<{ outcome: TopicsOutcome; inserted: number }>` — `no_key` when `model` null or no `ai_credentials` row; cap check per Global Constraints; one `runAiStep` named `"topics"` with `maxOutputTokens: 4_000`; `skipped_budget` → `budget_hit`; `failed` → `failed`; inserts survivors `status: "suggested", source: "ai", sourceRunId: runId` with `onConflictDoNothing()`.
  - `prompts.ts`: `export const TOPICS_SYSTEM: string` (role, the four intent definitions with one example each, rules: fit the site's business, no duplicates of listed pages or existing queries, no invented statistics, target queries a person would type) and `export function topicsPrompt(ctx: TopicContext): string` (labelled sections; omit the GSC section when `queries` is empty).

- [ ] **Step 1: Write failing tests** (fake `generate` returning a fixed object, PGlite db)

```ts
it("inserts validated suggestions as suggested/ai with the run id")          // 3 topics in → 3 rows, status "suggested", source "ai", sourceRunId = runId
it("dedupes within a batch and against existing keys")                       // "Cold Brew Shelf Life" + "cold brew shelf-life?" + an existing rejected "cold brew shelf life" → 0 inserted for that key
it("drops topics matching an existing page title or H1")
it("drops over-length and empty fields, keeps the rest")                     // title of 121 chars dropped; sibling kept
it("returns no_key without a model and makes no call")                       // generate not called
it("returns over_cap when committed + 40_000 exceeds the cap")               // cap 50_000, a running paid run with 20_000 unspent → over_cap, no call
it("returns budget_hit when the budget cannot cover the call")               // new TokenBudget(100)
it("works with no pages and no GSC")                                         // prompt contains site URL, no "Search Console" section; outcome "ran"
it("buildTopicContext keeps GSC queries with best position > 10, top 50 by impressions")
```

- [ ] **Step 2: Run** `pnpm vitest run tests/lib/topics/suggest.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `prompts.ts` and `suggest.ts` to the interfaces above.
- [ ] **Step 4: Run** the same — Expected: PASS.
- [ ] **Step 5: Commit** `feat(topics): suggest topics from crawl and Search Console`

---

### Task 3: `suggest-topics` task and automatic enqueue

**Files:**
- Create: `src/trigger/suggest-topics.ts`, `src/lib/topics/enqueue.ts`
- Modify: `src/trigger/audit.ts:67`, `src/trigger/daily-run.ts:55` (call `topicsAfterRun(db, payload.runId)` right after `proposeAfterRun`)
- Test: `tests/lib/topics/suggest-task.test.ts`, `tests/lib/topics/enqueue.test.ts`

**Interfaces:**
- Consumes: Task 2 `suggestTopics`, `TOPICS_TOKEN_BUDGET`; `loadProviderConfig`, `getModel`; `getAccountEntitlementById`, `hasPaidAccess`.
- Produces:
  - `export interface SuggestTopicsPayload { siteId: string; reason: "auto" | "manual" }`
  - `export const suggestTopicsTask` — `id: "suggest-topics"`, `machine: "small-1x"`, `maxDuration: 300`, `queue: { name: "suggest-topics", concurrencyLimit: 5 }`, retry like `propose-changes` (2 attempts). Validates payload (UUID, reason). Paused site → `{ skipped: "paused" }`, no run row. Creates/reuses a `runs` row `{ type: "topics", mode: "paid", status: "running", tokenBudget: TOPICS_TOKEN_BUDGET, triggerRunId, claimedBy }` the way `proposalRun` does. Loads the model like `ownerProposer` (error name only on failure → `model = null`). Calls `suggestTopics`. Outcome `ran` → `succeeded`; any other outcome → `failed` with fixed `error` from `TOPICS_FAILED_COPY[outcome]` and `internalError: "topics: <outcome>"`. `onFailure` marks a still-queued/running topics run `failed` with `TOPICS_FAILED_COPY.failed`.
  - `export const TOPICS_FAILED_COPY: Record<Exclude<TopicsOutcome,"ran">, string>` in `src/lib/topics/enqueue.ts`: `no_key` "Add your AI key in Settings to get topic suggestions.", `over_cap` "Your monthly AI token cap is reached. Topics will be suggested again next month or when you raise the cap.", `budget_hit` "Topic suggestions stopped at their token budget. Try again.", `failed` "Topic suggestions didn't finish. Try again."
  - `export async function enqueueTopics(siteId: string, reason: "auto" | "manual", key: string): Promise<void>` — `idempotencyKeys.create(key, { scope: "global" })`, `idempotencyKeyTTL: "1h"`.
  - `export async function topicsAfterRun(database: Db, runId: string, trigger = (siteId: string) => enqueueTopics(siteId, "auto", `topics:auto:${siteId}`)): Promise<boolean>` — same eligibility as `proposeAfterRun` (succeeded; daily, or audit in beta/paid; owner has paid access; site not paused), plus: account has an `ai_credentials` row, and the site has **no** `runs` row with `type = "topics"` and `status in ("succeeded","queued","running")`. Never throws; logs error name only.

- [ ] **Step 1: Write failing tests** (pattern: `tests/lib/queue/propose-task.test.ts` — mock `@trigger.dev/sdk` `task: cfg => cfg`)

```ts
// enqueue.test.ts
it("enqueues after a succeeded paid audit when no topics run has succeeded")
it("does not enqueue after a free audit")
it("does not enqueue when a topics run already succeeded")
it("does not enqueue when a topics run is queued or running")
it("does not enqueue without an AI key or for a paused site")
it("no_key run does not block the next automatic run")   // failed topics run exists → enqueues
it("never throws")                                       // trigger rejects → returns false
// suggest-task.test.ts
it("creates a topics run with mode paid and budget 40000, marks it succeeded on ran")
it("marks the run failed with the fixed copy on no_key / over_cap")
it("skips a paused site without a run row")
it("aborts on an invalid payload")
```

- [ ] **Step 2: Run** `pnpm vitest run tests/lib/topics` — Expected: new tests FAIL.
- [ ] **Step 3: Implement** the task, `enqueue.ts`, and the two one-line hook calls.
- [ ] **Step 4: Run** `pnpm vitest run tests/lib/topics tests/trigger-config.test.ts tests/lib/queue` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(topics): suggest-topics task, automatic until first success`

---

### Task 4: Topic decisions and server actions

**Files:**
- Create: `src/lib/topics/items.ts`, `src/app/sites/[siteId]/articles/actions.ts`
- Test: `tests/lib/topics/items.test.ts`, `tests/app/articles-actions.test.ts`

**Interfaces:**
- Consumes: Task 1, Task 3 `enqueueTopics`; `getSessionUser`, `getOwnedSite`, `getAccountEntitlement`, `hasPaidAccess`.
- Produces (`items.ts`, all scoped by `siteId`, return `false` when no row matched):
  - `setTopicStatus(db, siteId, topicId, status: TopicStatus, now = new Date()): Promise<boolean>` — sets `decidedAt` (null when back to `suggested`), `updatedAt`.
  - `setTopicIntent(db, siteId, topicId, intent: Intent): Promise<boolean>` — sets `intentEdited = true`.
  - `addManualTopic(db, siteId, input: { title: string; targetQuery: string; intent: Intent }): Promise<{ ok: true; id: string; promoted: boolean } | { ok: false; reason: "invalid" | "too_long" }>` — validates like `validateTopics` (sanitizer, limits, non-empty key); on an existing `(siteId, queryKey)` updates that row to `accepted` with the given title/targetQuery/intent, `intentEdited = true`, `promoted: true`; else inserts `source: "manual", status: "accepted"`.
  - `topicsRunsSince(db, siteId, since: Date): Promise<{ inFlight: boolean; count: number }>`
- Server actions (`"use server"`, redirect back to `/sites/${siteId}/articles?q=<code>` keeping `intent` and `status` filters, mirroring `queue/actions.ts` `back()` and `requirePaidOwner`): `acceptTopic(siteId, topicId)`, `rejectTopic(siteId, topicId)`, `restoreTopic(siteId, topicId)` (→ suggested), `changeIntent(siteId, topicId, intent)`, `addTopic(siteId, formData)`, `suggestMore(siteId)`. Paused site: `suggestMore` → `q=paused`; decisions allowed. `suggestMore`: in flight → `q=running`; `count >= 3` in last 24 h → `q=limit`; else `enqueueTopics(siteId, "manual", `topics:manual:${siteId}:${Date.now()}`)` → `q=suggesting` (hand-off error → `q=not_started`). Invalid intent or topic id → `notFound()`.

- [ ] **Step 1: Write failing tests**

```ts
// items.test.ts
it("accept/reject/restore set status and decidedAt")
it("setTopicIntent marks intentEdited")
it("addManualTopic inserts accepted/manual")
it("addManualTopic promotes an existing rejected topic with the owner's title and intent") // same key, promoted: true, one row
it("addManualTopic rejects empty or over-length input")
it("ignores a topic of another site")                                                      // returns false
// articles-actions.test.ts (pattern: tests/app/queue-actions.test.ts)
it("404s for a non-owner")
it("suggestMore enqueues once and redirects q=suggesting")
it("refuses while a topics run is in flight")          // q=running, trigger not called
it("refuses after 3 topics runs in 24 hours")          // q=limit
it("suggestMore on a paused site redirects q=paused")
it("changeIntent rejects an unknown intent")
```

- [ ] **Step 2: Run** `pnpm vitest run tests/lib/topics/items.test.ts tests/app/articles-actions.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `items.ts` and `actions.ts`.
- [ ] **Step 4: Run** the same — Expected: PASS.
- [ ] **Step 5: Commit** `feat(topics): owner decisions and articles actions`

---

### Task 5: Articles tab

**Files:**
- Create: `src/lib/dashboard/topics.ts`, `src/components/site/topics-content.tsx`, `src/components/site/topic-row.tsx`
- Modify: `src/app/sites/[siteId]/articles/page.tsx` (replace `ComingNext` with `<TopicsContent siteId=… searchParams=… />` inside `GatedTab`)
- Test: `tests/components/topic-row.test.tsx`, `tests/app/articles-page.test.tsx`

**Interfaces:**
- Consumes: Tasks 1, 3 (`TOPICS_FAILED_COPY`), 4 (actions); `RunInProgress`-style status block with `AutoRefresh`; `getCredentialSummary`; `gscConnections` (active row = connected).
- Produces:
  - `loadTopicsView(db, siteId, filters: { intent?: Intent; status?: TopicStatus }): Promise<{ topics: TopicRowData[]; latestRun: { status: RunStatus; error: string | null } | null; hasKey: boolean; gscConnected: boolean; counts: Record<TopicStatus, number> }>` — order: `suggested` first, then `accepted`, then `rejected`; within a status newest first. Default filter shows `suggested` + `accepted`.
  - `TopicRowData = { id; title; targetQuery; intent: Intent; reason; source; status: TopicStatus }`
  - `<TopicRow topic siteId filters />` — title, intent badge with a `<select>` of the four labels (hint as `title` attribute and visually-hidden text), target query in quotes, reason; buttons: suggested → Accept / Reject; accepted → Reject; rejected → Restore.
- Page copy (exact):
  - Header actions: "Suggest more topics", "+ Add topic" (form: Title, Target search query, Intent select).
  - GSC nudge (when not connected): "Connect Search Console for topics based on what people already search to find you." linking to `/sites/${siteId}/settings`.
  - No key: "Add your AI key in Settings to get topic suggestions." linking to `/account/ai`.
  - Run queued/running: "Suggesting topics…" / "This usually takes under a minute. New topics appear here when it finishes." with `AutoRefresh`.
  - Latest run failed: its `error` (fixed copy) as a notice.
  - Empty, key present: "No topics yet." + "Suggest topics" button.
  - Flash for `q`: `suggesting` "Suggesting topics now.", `running` "Topics are already being suggested.", `limit` "You can ask for new topics 3 times a day. Try again tomorrow.", `paused` "This site is paused, so HUI isn't suggesting topics for it.", `not_started` "That didn't start. Try again.", `added` "Topic added.", `promoted` "That topic already existed. It's now accepted with your changes.", `invalid` "Give the topic a title and a search query.", `too_long` "Keep the title under 120 characters and the query under 100."

- [ ] **Step 1: Write failing tests**

```ts
// topic-row.test.tsx
it("shows the intent label and a select with all four intents")
it("shows Accept and Reject for a suggested topic, Restore for a rejected one")
// articles-page.test.tsx (pattern: tests/app/queue-page.test.tsx)
it("lists suggested before accepted and hides rejected by default")
it("filters by intent from the query string")
it("shows the Search Console nudge only when GSC is not connected")
it("shows the no-key message when the account has no key")
it("shows the in-progress block while a topics run is running")
```

- [ ] **Step 2: Run** `pnpm vitest run tests/components/topic-row.test.tsx tests/app/articles-page.test.tsx` — Expected: FAIL.
- [ ] **Step 3: Implement** the loader, components and page, following existing site-tab styling (`queue-content.tsx`, `queue-item.tsx`).
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck && pnpm lint` — Expected: all pass.
- [ ] **Step 5: Commit** `feat(topics): Articles tab topic list with intent tags`
