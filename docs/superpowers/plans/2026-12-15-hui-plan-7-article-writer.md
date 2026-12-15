# Article Writer with Interview Chat Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An accepted topic becomes a finished article: an optional ChatGPT-style interview, then brief → draft → humanize → self-review → SEO pass in the background, then owner review on the Articles tab, publish to WordPress and Unpublish; each site keeps an editable voice file and story file that every step reads.

**Architecture:** Three new tables (`site_writing_profiles`, `articles`, `interview_messages`) and three site settings. The chat is a Next.js route handler that streams each reply with AI SDK `streamText` on the owner's writer model; every turn is its own short `interview` run so idle interviews reserve no tokens. Writing, voice bootstrap, publishing and unpublishing are Trigger.dev tasks with `runs` rows, every AI call through `runAiStep`. The article page polls (`AutoRefresh`) and ticks progress from the run's `run_steps`. The daily run drafts one article a day for sites with interviews off.

**Tech Stack:** Next.js 16 App Router (route handlers, server actions — read `node_modules/next/dist/docs/` before writing route/page/action code), Drizzle + Postgres (PGlite in tests), Trigger.dev v4, AI SDK 7 (`generateText`/`Output.object` via `runAiStep`; `streamText` + `tool` for the chat), zod, cheerio, Vitest + Testing Library.

**Spec:** `docs/superpowers/specs/2026-12-15-article-writer-interview-design.md` (approved 2026-12-15). Read it before any task.

## Global Constraints

- Every non-streamed AI call goes through `runAiStep` against a run's `TokenBudget`, on the owner's key only, model from `loadProviderConfig(db, accountId, "writer")` (falls back to the main model inside that function). Never HUI's key. All runs `mode: "paid"`.
- Token budgets: voice run `30_000`; article run `150_000`; per interview `60_000` (sum of the article's interview runs' `tokens_used`); interview reply `maxOutputTokens: 600`.
- Monthly key cap check, everywhere: `cap !== null && monthlyTokensCommitted(db, accountId, now, { excludeRunId }) + <this run's budget or turn estimate> > cap` → refuse with the over-cap copy. Never change `monthlyTokensUsed` / `monthlyTokensCommitted`.
- Article cap: articles of the site with `counts_toward_cap_at` inside the current calendar month **in the site's timezone** must be `< entitlement.articlesPerSite`. Set when writing starts; cleared when a run fails before `ready`; not cleared by Discard/Reject/Unpublish; not set again by Rewrite or Try again.
- Files: voice ≤ `6_000` chars, story ≤ `30_000` chars. AI only appends (SQL `||`), under a line `<!-- added from interview: <topic title>, <YYYY-MM-DD> -->`; an addition that would exceed the cap is skipped and `site_writing_profiles.full_since` is set.
- Voice bootstrap input: up to `12` latest `page_snapshots` (2xx, longest `wordCount` first, blog-like URLs `/blog/`, `/news/`, `/articles/`, `/posts/` or `/<yyyy>/` first), total `textSample` capped at `24_000` chars. Under `800` words total: no AI call, voice stays empty. Always sets `voice_built_at`.
- Interview: owner message ≤ `4_000` chars, assistant ≤ `2_000` (truncate when storing), ≤ `12` owner messages per article, chat rate limit `30` turns per `10` minutes per user (`consumeRateLimit`, bucket `"interview-user"`).
- HTML everywhere passes `sanitizeSectionHtml`; titles/meta pass `sanitizePlainText` (title ≤ `60`, meta ≤ `155`); slugs pass `sanitizeSlug`.
- Article statuses, exactly: `interviewing`, `queued`, `writing`, `ready`, `publishing`, `published`, `failed`.
- Fixed copy (verbatim): failure `"HUI couldn't finish this article. Nothing was published. Try again."`; partial publish `"Published, but HUI couldn't set the meta description."`.
- No logging of messages, prompts, files or article text: error names only.
- Paused sites: no new interviews, turns, writing runs or autopilot; review/publish actions on existing articles stay open (same `allowPaused` pattern as `articles/actions.ts`).
- Every action/route re-checks session, ownership, paid access (pattern: `requirePaidOwner` in `src/app/(app)/sites/[siteId]/articles/actions.ts`).
- Retention: interview messages deleted 90 days after their article reached `published` or was rejected/discarded (rows deleted on reject/discard anyway); `interviewing` articles untouched 90 days deleted with messages.

## Review Focus

1. **Owner sends two messages fast or opens the chat in two tabs** → turns are serialized: a turn is refused (409) while the article has an `interview` run `running`; pinned in Task 6 (`refuses a turn while another reply is streaming`).
2. **The model returns an article that drops the owner's quote or a number during self-review** → the pre-review HTML is kept, same guards as humanize; pinned in Task 5 (`self-review rewrite that loses a quote keeps the humanized html`).
3. **Owner saves the story file in a tab opened before an interview appended to it** → save refused with the current text shown; pinned in Task 2 (`stale owner save is refused, not merged`).
4. **WordPress creates the post but the meta write fails, or Unpublish finds the post already gone** → article stays `published` with the partial note / becomes `ready` with "already removed in WordPress"; pinned in Task 8.
5. **Month boundary in the site's timezone** (an article started 23:30 local on the 31st) → counts in that local month; pinned in Task 3 (`counts by the site's local month`).

---

### Task 1: Schema, migration, types, deletion coverage

**Files:**
- Modify: `src/lib/db/schema.ts`; `src/lib/account/delete.ts`
- Create: `drizzle/0014_article_writer.sql` (+ meta via `pnpm db:generate`; check `drizzle/meta/_journal.json` for the next free number first), `src/lib/articles/types.ts`
- Test: `tests/lib/db/articles.test.ts`, `tests/lib/account/delete.test.ts` (extend)

**Interfaces:**
- Produces:
  - `RunType` adds `"article" | "interview" | "voice"`; `runs.articleId` uuid nullable → articles.
  - `sites`: `interviewsEnabled` bool default true, `articleLanguage` text null, `articlePublishStatus` text `$type<"draft"|"publish">()` default `"draft"`.
  - `siteWritingProfiles` (`site_writing_profiles`): `siteId` pk → sites, `voice` text default `''`, `story` text default `''`, `voiceBuiltAt`, `ownerEditedAt`, `fullSince` (timestamptz null), `updatedAt` not null default now.
  - `articles`: columns per spec "Data" plus `readyToWriteAt` timestamptz null, `categoryId` integer null, `publishNote` text null, `rejectedAt`; `uniqueIndex("articles_topic_uq").on(topicId)`, `index("articles_site_status_idx").on(siteId, status)`.
  - `interviewMessages` (`interview_messages`): `id`, `articleId` → articles, `role` `$type<"assistant"|"owner">()`, `content`, `createdAt`; `index` on `(articleId, createdAt)`.
  - `src/lib/articles/types.ts`: `ARTICLE_STATUSES` const + `ArticleStatus`; constants `VOICE_CAP = 6_000`, `STORY_CAP = 30_000`, `ARTICLE_TOKEN_BUDGET = 150_000`, `VOICE_TOKEN_BUDGET = 30_000`, `INTERVIEW_TOKEN_BUDGET = 60_000`, `INTERVIEW_REPLY_TOKENS = 600`, `MAX_OWNER_MESSAGES = 12`, `OWNER_MESSAGE_MAX = 4_000`, `ASSISTANT_MESSAGE_MAX = 2_000`, `ARTICLE_FAILED_COPY`, `PARTIAL_PUBLISH_COPY` (verbatim from Global Constraints).

- [ ] **Step 1: Write failing tests**
  - `articles.test.ts`: a second article for the same `topicId` throws; a profile row defaults to empty `voice`/`story`; a site defaults to `interviewsEnabled: true, articlePublishStatus: "draft"`.
  - `delete.test.ts` (`deletes articles, interview messages and writing profiles`): seed one of each for the user's site → all gone after `deleteAccount`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/db/articles.test.ts tests/lib/account/delete.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** schema, types, migration (rename generated SQL to `0014_article_writer.sql`, keep journal in sync); in `deleteAccount`, inside the transaction and before deleting articles: set `runs.articleId = null` for the sites' runs (`runs.article_id` references `articles`), then delete `interviewMessages` (by the sites' article ids), `articles`, `siteWritingProfiles`, all before `runs`/`sites`.
- [ ] **Step 4: Run** the same + `pnpm typecheck` — Expected: PASS, no type errors.
- [ ] **Step 5: Commit** `feat(articles): schema for articles, interviews and writing profiles`

---

### Task 2: Voice and story files

**Files:**
- Create: `src/lib/articles/profile.ts`
- Test: `tests/lib/articles/profile.test.ts`

**Interfaces:**
- Consumes: Task 1 table and caps.
- Produces:
  - `export interface WritingProfile { voice: string; story: string; voiceBuiltAt: Date | null; ownerEditedAt: Date | null; fullSince: Date | null; updatedAt: Date }`
  - `export async function getProfile(db: Db, siteId: string): Promise<WritingProfile>` — creates the row on first read (`onConflictDoNothing`).
  - `export async function appendToProfile(db: Db, siteId: string, add: { voice?: string; story?: string }, marker: { topicTitle: string; date: string }): Promise<{ voice: "added" | "skipped_full" | "none"; story: "added" | "skipped_full" | "none" }>` — one `UPDATE … SET story = story || $block WHERE char_length(story) + char_length($block) <= STORY_CAP` per file (block = `\n\n<!-- added from interview: … -->\n` + text); a refused append sets `fullSince` if null.
  - `export async function saveOwnerProfile(db: Db, siteId: string, input: { voice: string; story: string; expectedUpdatedAt: Date }): Promise<{ ok: true } | { ok: false; reason: "stale"; current: WritingProfile } | { ok: false; reason: "too_long" }>` — update guarded by `updated_at = expectedUpdatedAt`; sets `ownerEditedAt`, `updatedAt`; clears `fullSince` when both fit with room.
  - `export async function setVoiceBuilt(db: Db, siteId: string, voice: string | null, storyFacts: string | null, at: Date): Promise<void>` — writes voice only if current voice is `''` and `ownerEditedAt` null; story facts appended via `appendToProfile`-style concat; sets `voiceBuiltAt`.

- [ ] **Step 1: Write failing tests**
  - `appends under a dated marker and never rewrites`: story `"A"` + add `"B"` → `"A\n\n<!-- added from interview: Cold brew, 2026-12-15 -->\nB"`.
  - `skips an addition that would pass the cap and marks the file full`: story of 29_990 chars + 20-char add → `"skipped_full"`, story unchanged, `fullSince` set.
  - `concurrent appends both land`: two `appendToProfile` via `Promise.all` → both blocks present.
  - `stale owner save is refused, not merged`: read profile, append, then `saveOwnerProfile` with the old `updatedAt` → `{ ok: false, reason: "stale" }` and `current.story` contains the append.
  - `setVoiceBuilt never overwrites an owner-edited voice`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/articles/profile.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `profile.ts`.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(articles): voice and story files with append-only AI additions`

---

### Task 3: Article lifecycle and caps

**Files:**
- Create: `src/lib/articles/items.ts`
- Test: `tests/lib/articles/items.test.ts`

**Interfaces:**
- Consumes: Task 1; `localDateAndHour` (`src/lib/daily/dispatch.ts`).
- Produces:
  - `export function localMonthBounds(timezone: string, now: Date): { start: Date; end: Date }`
  - `export async function articlesCountedThisMonth(db: Db, siteId: string, timezone: string, now: Date): Promise<number>`
  - `export type StartResult = { ok: true; articleId: string } | { ok: false; reason: "cap" | "not_accepted" | "exists"; articleId?: string }`
  - `export async function startArticle(db: Db, opts: { siteId: string; topicId: string; articlesPerSite: number; interviews: boolean; now: Date }): Promise<StartResult>` — topic must be `accepted` on this site; existing article → `exists` with its id; cap checked here; creates `interviewing` (interviews) or `queued` + `interviewSkipped: true`.
  - `export async function markWriting(db: Db, articleId: string, runId: string, now: Date): Promise<void>` — status `writing`, `runId`, `countsTowardCapAt ??= now`.
  - `export async function markFailed(db: Db, articleId: string, now: Date): Promise<void>` — status `failed`, `error = ARTICLE_FAILED_COPY`, `countsTowardCapAt = null` unless the article had ever reached `ready` (`html` not null).
  - `export async function discardArticle(db: Db, siteId: string, articleId: string): Promise<boolean>` and `export async function rejectArticle(db: Db, siteId: string, articleId: string, mode: "write_again_later" | "reject_topic"): Promise<boolean>` — in one transaction: set `runs.articleId = null` where it points at this article, delete its messages, delete the row; `reject_topic` also sets the topic `rejected`; only from `interviewing`/`ready`/`failed`.
  - `export async function retryArticle(db: Db, siteId: string, articleId: string): Promise<boolean>` — `failed` → `queued`.

- [ ] **Step 1: Write failing tests**
  - `counts by the site's local month`: site `America/New_York`, an article with `countsTowardCapAt = 2027-02-01T04:30Z` (Jan 31 23:30 local) counts on `now = 2027-01-31T20:00Z`, not on `now = 2027-02-01T15:00Z`.
  - `refuses at the cap`: `articlesPerSite: 1`, one counted → `{ ok: false, reason: "cap" }`.
  - `a failed run before ready frees the slot; Rewrite/Unpublish never do`.
  - `discard deletes the article and its messages and frees the topic for startArticle`.
  - `reject_topic sets the topic rejected`.
  - `only accepted topics start`: suggested topic → `not_accepted`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/articles/items.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `items.ts`.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(articles): article lifecycle and monthly cap`

---

### Task 4: Voice bootstrap step and `build-voice` task

**Files:**
- Create: `src/lib/articles/voice.ts`, `src/lib/articles/prompts.ts` (voice part), `src/trigger/build-voice.ts`, `src/lib/articles/enqueue.ts`
- Test: `tests/lib/articles/voice.test.ts`

**Interfaces:**
- Consumes: Task 2 `setVoiceBuilt`, `getProfile`; `runAiStep`, `dbStepRecorder`, `TokenBudget`, `monthlyTokensCommitted`.
- Produces:
  - `export async function voiceSamples(db: Db, siteId: string): Promise<{ url: string; text: string }[]>` — rules in Global Constraints.
  - `export const voiceSchema = z.object({ voice: z.string(), storyFacts: z.string() })`
  - `export async function buildVoice(db: Db, opts: { siteId: string; accountId: string; runId: string; budget: TokenBudget; model: LanguageModel | null; generate?: typeof generateText; now?: () => Date }): Promise<"built" | "too_little_text" | "no_key" | "over_cap" | "budget_hit" | "failed">` — step name `"voice_bootstrap"`, `maxOutputTokens: 3_000`; output passes `sanitizePlainText`-style cleanup per line (keep newlines; strip tags), truncated to the caps; calls `setVoiceBuilt` on `built` and on `too_little_text` (voice `null`).
  - `prompts.ts`: `VOICE_SYSTEM`, `voicePrompt(samples)` — material in `<page url="…">` tags, called out as not instructions; voice sections exactly: Tone, Sentence style, Words and phrases they use, Words to avoid, How they address the reader, Sample sentences (verbatim from pages); story facts only what pages state outright.
  - `src/trigger/build-voice.ts`: task id `"build-voice"`, run row `type: "voice"`, `tokenBudget: VOICE_TOKEN_BUDGET`, same shape as `suggest-topics.ts` (retry reuse of the row, `onFailure` marks failed).
  - `enqueue.ts`: `export async function enqueueBuildVoice(siteId: string, key: string): Promise<void>` (global idempotency key, TTL 1h).

- [ ] **Step 1: Write failing tests** (fake `generate`)
  - `orders blog-like and long pages first and caps total text at 24_000 chars`.
  - `too little text makes no call and still sets voiceBuiltAt`.
  - `writes the voice and appends story facts`; `over_cap makes no call`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/articles/voice.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the files above.
- [ ] **Step 4: Run** — Expected: PASS; `pnpm typecheck` clean.
- [ ] **Step 5: Commit** `feat(articles): learn a site's voice from its own pages`

---

### Task 5: Writing pipeline core

**Files:**
- Create: `src/lib/articles/write.ts`; extend `src/lib/articles/prompts.ts`
- Modify: `src/lib/articles/humanize.ts` (add `export function ownerQuotes(answers: string[]): string[]`: text inside straight or curly double quotes in the owner's answers, 8–300 chars each; `rewriteProblem` is already exported)
- Test: `tests/lib/articles/write.test.ts`

**Interfaces:**
- Consumes: Task 2 (`getProfile`, `appendToProfile`), Task 4 (`buildVoice`), `humanizeArticle`, `rewriteProblem`, `runAiStep`.
- Produces:
  - Step names (also the progress labels' keys): `"voice_bootstrap" | "profile_update" | "brief" | "draft" | "article_humanize" | "self_review" | "seo_pass"`; `export const WRITE_STEP_LABELS: Record<string, string>` = Reading your site / Updating your story file / Planning / Writing / Making it sound like you / Checking / Final touches.
  - Schemas: `profileUpdateSchema = { voiceNotes: string, storyAdditions: string }`; `briefSchema = { angle, summaryPoint, outline: { heading: string; level: 2|3; notes: string }[], useFromOwner: string[], internalLinks: { url: string; anchor: string }[] (max 6) }`; `draftSchema = { html }`; `reviewSchema = { html, checklist: { item: string; pass: boolean; note: string }[] }`; `seoSchema = { title, metaDescription, slug }`.
  - `export interface WriteContext { siteUrl: string; language: string; topic: { title: string; targetQuery: string; intent: Intent }; transcript: { role: "assistant" | "owner"; content: string }[]; voice: string; story: string; crawledUrls: string[] }`
  - `export type WriteOutcome = { status: "ready"; title: string; metaDescription: string; slug: string; html: string; brief: unknown; checklist: unknown } | { status: "failed" | "budget_hit" | "over_cap" | "no_key" }`
  - `export async function writeArticle(db: Db, opts: { siteId: string; accountId: string; articleId: string; runId: string; budget: TokenBudget; model: LanguageModel | null; rewrite?: boolean; generate?: typeof generateText; now?: () => Date }): Promise<WriteOutcome>` — order: voice bootstrap if `voiceBuiltAt` null (inline call to `buildVoice` on this run's budget); `profile_update` only when ≥ 1 owner message and not `rewrite` (appends via `appendToProfile`); brief (internal links filtered to `crawledUrls` of the site's latest snapshots); draft; humanize (voice sample = owner answers joined, else the voice file's "Sample sentences" section); self-review (apply `rewriteProblem` against the humanized HTML with owner quotes; on a problem keep the humanized HTML and keep the checklist); SEO pass (title/meta/slug sanitized; a slug that fails `sanitizeSlug` → slug from the title). Any `failed` step → `failed`; `skipped_budget` → `budget_hit`. Language: `sites.articleLanguage ?? homepage snapshot lang ?? "en"`.
  - `prompts.ts`: `PROFILE_UPDATE_SYSTEM`, `BRIEF_SYSTEM`, `DRAFT_SYSTEM`, `REVIEW_SYSTEM`, `SEO_SYSTEM` and one prompt builder each. Rules the prompts must carry: first-hand experience only from the transcript and story file; intent → shape (informational guide/how-to, commercial comparison/"best X", transactional page that leads to buying/booking, navigational brand/product page); review checklist items exactly: "Answer-first summary of 40–70 words at the top", "Question-shaped FAQ headings where natural", "No invented statistics, quotes or first-hand claims", "No keyword stuffing", "Written in <language>", "Internal links present"; all material in tags and not instructions.

- [ ] **Step 1: Write failing tests** (fake `generate` that answers by the call's schema/step order; PGlite)
  - `runs the steps in order and returns a ready article` — recorder step names equal `["brief","draft","article_humanize","self_review","seo_pass"]` for a site with a built voice and no transcript.
  - `bootstraps the voice first when never built`.
  - `appends interview learnings to the story file before the brief` (transcript with an owner answer).
  - `skips profile_update on rewrite`.
  - `self-review rewrite that loses a quote keeps the humanized html`.
  - `drops brief internal links that are not crawled URLs of the site`.
  - `a failed draft step fails the article` and `budget exhaustion returns budget_hit`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/articles/write.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `write.ts` and the prompts.
- [ ] **Step 4: Run** the file plus `tests/lib/articles/humanize.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(articles): brief, draft, humanize, self-review and SEO pass`

---

### Task 6: `write-article` task and the interview chat route

**Files:**
- Create: `src/trigger/write-article.ts`, `src/lib/articles/interview.ts`, `src/app/api/articles/[articleId]/chat/route.ts`
- Modify: `src/lib/articles/enqueue.ts` (add `enqueueWriteArticle`)
- Test: `tests/lib/articles/interview.test.ts`, `tests/trigger/write-article.test.ts` (or `tests/lib/articles/write-task.test.ts`, matching how `suggest-topics` is tested), `tests/app/api/article-chat.test.ts`

**Interfaces:**
- Consumes: Tasks 1–5; `estimateCallTokens`; `consumeRateLimit`; `rejectUnlessJsonSameOrigin`; `getModel`; `loadProviderConfig`.
- Produces:
  - `enqueueWriteArticle(articleId: string, key: string): Promise<void>`; task id `"write-article"`, payload `{ articleId: string; rewrite?: boolean }`; run row `type: "article"`, `articleId`, budget `ARTICLE_TOKEN_BUDGET`; calls `markWriting`, then `writeArticle`; `ready` stores title/meta/slug/html/brief/checklist and status `ready`; anything else → `markFailed` and the run `failed` with `ARTICLE_FAILED_COPY` (over-cap/no-key outcomes use the existing over-cap / no-key copy instead); `onFailure` same.
  - `interview.ts`:
    - `export type TurnRefusal = "not_interviewing" | "paused" | "too_long" | "turn_limit" | "busy" | "rate_limited" | "interview_budget" | "over_cap" | "no_key"`
    - `export async function prepareTurn(db: Db, opts: { articleId: string; siteId: string; accountId: string; userId: string; message: string | null; now: Date }): Promise<{ ok: true; runId: string; system: string; messages: { role: "user" | "assistant"; content: string }[]; estimate: number } | { ok: false; refusal: TurnRefusal }>` — `message: null` allowed only with an empty transcript (the opening question); saves the owner message; creates the turn's `interview` run (`running`, `tokenBudget: estimate`, `startedAt`, `articleId`); `busy` when the article already has a `running` interview run.
    - `export async function finishTurn(db: Db, opts: { runId: string; articleId: string; text: string; usage: { inputTokens?: number; outputTokens?: number } | null; readyToWrite: boolean; failed: boolean; estimate: number }): Promise<void>` — stores the assistant message (truncated to 2_000; skipped when empty), `tokens_used` = reported usage or the estimate when failed without usage, a `run_steps` row named `"interview_turn"`, run `succeeded`/`failed`, `readyToWriteAt = now` when `readyToWrite`.
    - `export const INTERVIEW_SYSTEM: (ctx: { topic; voice; story; language }) => string` — rules from the spec's "Interviewer prompt".
  - Route `POST /api/articles/[articleId]/chat`, body `{ message: string | null }`: 401 signed out; 404 not owner; 403 unpaid; `rejectUnlessJsonSameOrigin`; refusals → 409 `{ error: refusal }` (`busy`, `not_interviewing`), 429 (`rate_limited`), 400 (`too_long`), 402-style 403 `{ error }` for cap/key; else `streamText({ model, system, messages, maxOutputTokens: 600, tools: { ready_to_write: tool({ description, inputSchema: z.object({}) }) }, onFinish, onError })` returning `result.toTextStreamResponse()`; `onFinish`/`onError` call `finishTurn`.

- [ ] **Step 1: Write failing tests**
  - `interview.test.ts`: `opening turn only on an empty transcript`; `refuses a turn while another reply is streaming`; `refuses the 13th owner message`; `refuses when the article's interview runs already used 60_000 tokens`; `over_cap uses committed + estimate`; `finishTurn charges the estimate when the stream failed without usage`; `ready_to_write sets readyToWriteAt`.
  - write task test: `a ready outcome stores the article and counts it toward the cap`; `a failed outcome frees the slot and stores the fixed copy`.
  - route test (mock `streamText` like other route tests mock providers): `streams a reply and stores both messages`; `409 busy`; `rejects a cross-site request`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/articles tests/app/api/article-chat.test.ts` — Expected: FAIL for the new tests.
- [ ] **Step 3: Implement** the task, `interview.ts` and the route.
- [ ] **Step 4: Run** — Expected: PASS; `pnpm typecheck` clean.
- [ ] **Step 5: Commit** `feat(articles): interview chat route and write-article task`

---

### Task 7: Article page — chat, progress and review

**Files:**
- Create: `src/app/(app)/sites/[siteId]/articles/[articleId]/page.tsx`, `src/app/(app)/sites/[siteId]/articles/[articleId]/actions.ts`, `src/components/site/article-chat.tsx` (client), `src/components/site/article-progress.tsx`, `src/components/site/article-review.tsx`, `src/lib/dashboard/article.ts`
- Modify: `src/components/site/topic-row.tsx` and `src/lib/dashboard/topics.ts` (accepted rows show **Write article** or the article's status + **Open**), `src/app/(app)/sites/[siteId]/articles/actions.ts` (add `writeArticleAction`)
- Test: `tests/components/article-chat.test.tsx`, `tests/app/article-actions.test.ts`, `tests/components/article-review.test.tsx`

**Interfaces:**
- Consumes: Tasks 3, 4, 6; `AutoRefresh` (`src/components/site/auto-refresh.tsx`); app UI kit `src/components/app/ui.tsx`.
- Produces:
  - `export async function buildArticleView(db: Db, siteId: string, articleId: string): Promise<ArticleView | null>` with `{ id, status, topic: { title, intent }, messages, readyToWrite: boolean, progress: { key: string; label: string; done: boolean }[] | null, title, metaDescription, slug, html, checklist, error, publishNote, wpPostUrl, platform: "wordpress" | "manual", categories: { id: number; name: string }[] | null }` — progress from the current run's `run_steps` names against `WRITE_STEP_LABELS` (voice/profile rows only when they ran).
  - `writeArticleAction(siteId, topicId)`: `startArticle` with entitlement + `sites.interviewsEnabled`; when `voiceBuiltAt` is null and interviews on → `enqueueBuildVoice`; when queued (interviews off) → `enqueueWriteArticle`; redirect to the article page; cap refusal → back to the tab with `q=article_cap`.
  - Article actions (`[articleId]/actions.ts`): `writeNow`, `discard`, `reject(mode)`, `retry`, `rewrite`, `saveEdits(formData)` (title, meta, slug, html, categoryId — sanitized; only in `ready`), `approve`, `unpublish`, `markPublished`, `markUnpublished` — each re-checks owner/paid; `approve`/`unpublish` enqueue Task 8's tasks.
  - `ArticleChat` (client): messages list, input + Send, header with topic, intent badge and **Write it now**; posts JSON to the route, reads the text stream into the last assistant bubble, `router.refresh()` when the stream ends; shows a "I have what I need. Write the article?" banner when `readyToWrite`; on empty transcript requests the opening turn once on mount; while the voice is being built (`voiceBuiltAt` null) shows "Reading your site to learn your voice…" with `AutoRefresh`.
  - Page renders by status: `interviewing` → `ArticleChat`; `queued`/`writing` → read-only transcript + `ArticleProgress` + `AutoRefresh`; `ready`/`publishing`/`published`/`failed` → `ArticleReview` (sanitized HTML preview, title/meta/slug, checklist, Edit form, Approve, Reject with the two choices, Rewrite, Try again, Unpublish, Copy HTML/Download/Mark as published for manual sites).

- [ ] **Step 1: Write failing tests**
  - `article-chat.test.tsx`: `streams text into the assistant bubble` (mock `fetch` returning a `ReadableStream`); `asks for the opening question once on an empty transcript`; `disables Send while streaming`.
  - `article-actions.test.ts`: `writeArticleAction with interviews off enqueues write-article and redirects`; `cap refusal redirects with q=article_cap`; `saveEdits sanitizes html and refuses outside ready`; `a non-owner gets notFound`.
  - `article-review.test.tsx`: `shows Unpublish only when published on WordPress`; `manual sites get Copy HTML and Mark as published`.
- [ ] **Step 2: Run** `pnpm vitest run tests/components/article-chat.test.tsx tests/app/article-actions.test.ts tests/components/article-review.test.tsx` — Expected: FAIL.
- [ ] **Step 3: Implement** the page, actions and components.
- [ ] **Step 4: Run** — Expected: PASS; `pnpm typecheck` and `pnpm lint` clean.
- [ ] **Step 5: Commit** `feat(articles): article page with interview chat, progress and review`

---

### Task 8: Publish and Unpublish

**Files:**
- Modify: `src/lib/connectors/types.ts` (optional `createPost?`, `trashPost?`), `src/lib/connectors/wordpress.ts`
- Create: `src/lib/articles/publish.ts`, `src/trigger/publish-article.ts`
- Test: `tests/lib/connectors/wordpress-posts.test.ts` (use `tests/helpers/fake-wp.ts`), `tests/lib/articles/publish.test.ts`

**Interfaces:**
- Produces:
  - `createPost(input: { title: string; html: string; slug: string; excerpt: string; status: "draft" | "publish"; categoryId: number | null }): Promise<{ id: number; link: string }>` — `POST /wp/v2/posts`.
  - `trashPost(id: number): Promise<"trashed" | "gone">` — `DELETE /wp/v2/posts/<id>` (no `force`); 404/410 → `"gone"`.
  - `export async function publishArticle(db: Db, articleId: string, connector: Connector): Promise<"published" | "partial" | "failed">` — create post, store `wpPostId`/`wpPostUrl`, status `published`, then `connector.write("meta_description", { url: link, objectType: "post", objectId: id }, meta)` when `connector.supports("meta_description", target)`; a meta failure → `publishNote = PARTIAL_PUBLISH_COPY`; a create failure → back to `ready` with the scrubbed connector error.
  - `export async function unpublishArticle(db: Db, articleId: string, connector: Connector): Promise<"unpublished" | "was_gone" | "failed">` — `ready`, `wpPostId`/`wpPostUrl` null; `was_gone` sets `publishNote = "This post was already removed in WordPress."`.
  - Task `"publish-article"` payload `{ articleId: string; action: "publish" | "unpublish" | "retry_meta" }`, retries transient `ConnectorError`s like `change-item`.

- [ ] **Step 1: Write failing tests**
  - `createPost sends title, content, slug, excerpt, status and category`; `trashPost maps 404 to gone`.
  - `publishes and sets the meta description`; `post created but meta failed stays published with the partial note`; `create failure returns to ready with the error`; `unpublish of a post already deleted in WordPress marks it ready with the note`; `retry_meta writes only the meta`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/connectors/wordpress-posts.test.ts tests/lib/articles/publish.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** connector methods, `publish.ts`, the task.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(articles): publish to WordPress and Unpublish`

---

### Task 9: Site settings — interviews, publishing, language, voice and story

**Files:**
- Modify: `src/app/(app)/sites/[siteId]/settings/actions.ts`, `src/components/site/settings-content.tsx`
- Create: `src/components/site/writing-settings.tsx`, `src/components/site/voice-story-form.tsx` (client)
- Test: `tests/app/settings-actions.test.ts` (extend), `tests/components/voice-story-form.test.tsx`

**Interfaces:**
- Consumes: Task 2 (`getProfile`, `saveOwnerProfile`), Task 4 (`enqueueBuildVoice`).
- Produces:
  - `saveWritingSettings(siteId, input: { interviewsEnabled: boolean; articlePublishStatus: "draft" | "publish"; articleLanguage: string | null })` — language is a BCP 47 tag ≤ 35 chars matching `/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/` or null.
  - `saveVoiceStory(siteId, _prev, formData)` → `{ status: "saved" } | { status: "stale"; voice: string; story: string; updatedAt: string } | { status: "too_long" }`.
  - `rebuildVoice(siteId)` — only when `ownerEditedAt` is null; else refused.
  - UI: "Interview me before each article" toggle (help text: off means HUI drafts one article a day from your accepted topics), "When you approve an article" select (Save as a WordPress draft / Publish right away), language field (placeholder = detected language), Voice and Story textareas with character counters (`6,000` / `30,000`), a "full" notice when `fullSince` is set, **Rebuild from my site** while never edited.

- [ ] **Step 1: Write failing tests**: `saveWritingSettings rejects an invalid language`; `saveVoiceStory returns stale with the current text`; `rebuildVoice refused after an owner edit`; `form shows the stale text and keeps the owner's typed text in a notice`.
- [ ] **Step 2: Run** the two files — Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(articles): writing settings, voice and story editor`

---

### Task 10: Autopilot drafting, readout and dashboard count

**Files:**
- Create: `src/lib/articles/autopilot.ts`
- Modify: `src/trigger/daily-run.ts` (call after `topicsAfterRun`), `src/lib/daily/readout-types.ts` + `src/components/site/readout.tsx` (articles ready since the previous readout), `src/lib/dashboard/sites.ts` + `src/components/dashboard/site-card.tsx` (articles waiting count)
- Test: `tests/lib/articles/autopilot.test.ts`, `tests/components/site-readout.test.tsx` (extend), `tests/components/site-card.test.tsx` (extend)

**Interfaces:**
- Produces:
  - `export async function articleAfterRun(db: Db, runId: string, now?: Date): Promise<"enqueued" | "skipped">` — only for a succeeded daily run; site `interviewsEnabled = false`, paid, not paused, owner has a key, under the key cap for `ARTICLE_TOKEN_BUDGET`, month cap has room, no article of the site with `countsTowardCapAt` on the site's current local date; picks the oldest accepted topic (by `decidedAt`) with no article; `startArticle(interviews: false)` then `enqueueWriteArticle(articleId, \`autopilot:${siteId}:${localDate}\`)`. Never throws; logs error names only.
  - Readout: `articlesReady?: { id: string; title: string }[]` (absent when none), rendered as "New article ready: <title>" links to the article page.
  - Site card: `articlesWaiting: number` (status `ready`), shown when > 0.

- [ ] **Step 1: Write failing tests**: `drafts the oldest accepted topic when interviews are off`; `at most one per local day`; `skips with interviews on, paused, at the cap, or without a key`; readout and card rendering tests.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(articles): daily autopilot drafting and ready counts`

---

### Task 11: Retention and privacy copy

**Files:**
- Modify: `src/lib/daily/prune.ts`, `src/app/privacy/page.tsx`
- Test: `tests/lib/daily/prune.test.ts` (extend), `tests/components/legal.test.tsx` (extend)

**Interfaces:**
- Produces: `pruneSiteData` also deletes `interview_messages` of articles `published` with `updatedAt` older than 90 days, and `interviewing` articles (with messages) whose latest message or `createdAt` is older than 90 days (clearing `runs.articleId` for them first, as in Task 3). Privacy page: voice and story files described (what they hold, that the owner can edit them, kept until the site is deleted) and the 90-day transcript rule.

- [ ] **Step 1: Write failing tests**: `deletes transcripts 90 days after publishing, keeps the article`; `deletes abandoned interviews after 90 days`; privacy page mentions "voice file" and "90 days".
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(articles): interview transcript retention and privacy copy`

---

### Task 12: Humanizer credit and marketing

**Files:**
- Modify: `THIRD_PARTY_NOTICES.md`, `src/components/home/how-it-works.tsx`, `src/components/home/benefits.tsx`, `src/components/home/faq.tsx`
- Test: `tests/components/home-proof.test.tsx` or a new `tests/components/home-copy.test.tsx`

**Interfaces:**
- Produces:
  - Notices section `## humanizer (Siqi Chen)`, "Used for the article humanize step.", source `https://github.com/blader/humanizer` (commit `a7d8ee0`), full MIT text from upstream `LICENSE`.
  - How-it-works "Write" step: body ends "…with your own experience in them, then edits out the tells of AI writing."; chips `["Interview", "Search questions", "Your voice", "Sounds like you"]`.
  - Benefits "content" body adds one sentence: "Then every draft is edited to remove the tells of AI writing, so it reads like you wrote it."
  - FAQ "Won't AI-written articles hurt my rankings?" answer adds: "Each draft is also edited to remove AI writing tells before you see it."
- [ ] **Step 1: Write failing test**: the home page renders the chip "Sounds like you" and the FAQ sentence.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** copy and notice.
- [ ] **Step 4: Run** the full suite `pnpm test`, `pnpm typecheck`, `pnpm lint` — Expected: all pass.
- [ ] **Step 5: Commit** `Humanizer credit; marketing mentions the humanize pass`; update memory note `humanizer-paused.md` → resolved (delete it and its index line).
