# Plan 9: post rewrites — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When the owner accepts an "Improve page" topic, HUI's writer rewrites the existing post. The owner reviews it beside the current version. On approval, HUI replaces the post through the change queue: a stale check runs first, the old content is kept and Undo is available.

**Architecture:**
- A pure **keep-token** module turns a post's raw content into neutral HTML the writer can edit. Images, embeds, shortcodes, tables and non-text blocks become `[[keep:N]]` tokens, and the module puts them back afterwards. The same module checks any whole-post write, so the connector itself refuses a rewrite that lost or invented media.
- Improve topics become `revise` articles that go through the existing writer pipeline with extra context.
- Approving a revise article creates one approved `post_rewrite` change item, which goes through the existing queue (`applyItem`/`undoItem`). Each item result is copied back onto the article.

**Tech Stack:** TypeScript, Next.js app router (read `AGENTS.md`), Drizzle + Postgres, Vitest with PGlite (`tests/helpers/db.ts`), Trigger.dev, cheerio, pnpm.

**Spec:** `docs/superpowers/specs/2026-12-15-topic-gaps-improve-competitors-design.md` — Part 2, "Platform-neutral by design" and "Decisions from the builder check". Plan 8 (merged) made the improve topics this plan consumes.

## Update 2026-12-16 (approved design: `docs/superpowers/specs/2026-12-16-articles-on-fable-design.md`)

- **Run this plan first, on WordPress.** Order: plan 9 → plan 11 (Shopify) → plan 12 (GitHub). Don't wait for the
  connectors: build plan 9 against WordPress now (coffeeinformer.com is connected and has improve topics waiting). When
  plan 11 and plan 12 run, each turns on `post_rewrite` for its connector by following the rulings in the next section.
  Until a connector supports it, its sites show `CONNECT_TO_REWRITE`.
- **Keys: existing logic, unchanged.** The writer loads models with `loadProviderConfig(db, accountId, purpose)` and
  checks with `getActiveKey`. That means the account's own key, or HUI's free Google key for a paying account with none.
  Revise articles follow that same path: no new key code, no `aiCredentials` reads.
- **Models:** "Optimize models automatically" keeps Claude Opus 5.5 for writing (`MODEL_TIERS` unchanged). Claude Fable
  5.2 stays a model owners can pick themselves.
- **Free-model safeguards come first** (Task 0). On 2026-12-16 Gemini refused a schema with a bounded array of
  objects, and every topic run failed.

## Before executing: integrations land first

Per the 2026-12-16 update, this plan runs on WordPress before the Shopify and GitHub connectors. Whenever a connector exists (now, or when plans 11 and 12 run), re-read `src/lib/connectors/types.ts`, `registry.ts`, `queue/apply.ts` (`canWrite`) and the `change_items.mode` values, then apply these rulings:
- Wherever this plan says "WordPress connector" for `post_rewrite`, implement it on every connector that can read and write post bodies. Shopify articles/pages use format `html` (`body_html`). GitHub content files use `markdown`. If the GitHub connector exists, Task 1 also implements `markdown` locking: frontmatter, images, fenced code, raw HTML, MDX/JSX and shortcodes become pieces. That replaces the `unsupported_format` stub.
- `siteCanRewrite` and every other check ask `connector.supports("post_rewrite", …)` and never test `platform === "wordpress"`. Use whatever write mode the integrations introduced in place of `mode: "wordpress"`.
- A GitHub connector that applies through a pull request makes the item wait. Task 6's sync treats a not-yet-merged item as `publishing`, so the article follows the item status and never assumes the write is live.

## Global Constraints

- Nothing reaches the live site without the owner approving it. `post_rewrite` goes in `NEVER_AUTO`, and revise articles are never auto-published. Autopilot keeps drafting `kind = 'new'` topics only.
- The rewrite never changes the post's URL/slug, title or categories. A better SEO title or meta description is queued as separate `seo_title` / `meta_description` pending items.
- Media and block markup survive exactly. Every piece the keep module locks appears exactly once in the written content, byte-for-byte. No AI-written HTML adds media. The writer's own HTML passes `sanitizeSectionHtml` unchanged.
- The live post must still equal what HUI drafted from (stale check). An owner edit after drafting makes the item `stale`, and the article shows Rebuild.
- Only `article` and `page` kinds are revised (plan 8 already guarantees improve targets are one of those).
- Rewrites need a connector that supports `post_rewrite` for the resolved target (today: WordPress). Without one, the improve topic shows `CONNECT_TO_REWRITE` instead of a write button.
- A rewrite counts toward the monthly article cap like a new article.
- Every schema sent to a model has no `minItems` or `maxItems` anywhere (Gemini: "too many states for serving"). Enforce
  list lengths in code after parsing. Numeric bounds and `minLength` are allowed; Gemini accepts the ones in use today.
- Every exported schema used with `runAiStep` is listed in `AI_SCHEMAS` (Task 0), so the check covers it.
- Platform-neutral seams: the keep module takes a `ContentFormat` (`"html" | "blocks" | "markdown"`). This plan implements `html` (classic WordPress, Shopify `body_html`) and `blocks` (Gutenberg). `markdown` returns `{ ok: false, reason: "unsupported_format" }` until the GitHub connector plan adds it.
- Logs carry error names only: never content, URLs, prompts or queries. User-visible failures use fixed copy.
- Exact copy (put in `src/lib/articles/copy.ts`):
  - `CONNECT_TO_REWRITE = "Connect your site so HUI can rewrite this page."`
  - `REWRITE_PAGE_BUILDER = "This page is built with a page builder, so HUI can't rewrite it safely."`
  - `REWRITE_MOSTLY_LOCKED = "This page is mostly images and embeds, so there's little for HUI to rewrite."`
  - `REWRITE_NOT_FOUND = "HUI couldn't find this page in WordPress. Run a new check, then try again."`
  - `REWRITE_STALE = "The post changed since HUI drafted this rewrite. Rebuild it to start from the current version."`
  - `REWRITE_UNDONE = "Undone. The old version is back on your site."`
  - `REPLACED_BY_REWRITE = "Replaced by the post rewrite."`

## Review Focus

- **A Gutenberg post with an image block, a gallery, an embed and a custom block between paragraphs.** Expected: after rewrite and apply, every one of those blocks is byte-identical and in the place the writer put its token, and the post is still a block post. Test: Task 1 `round-trips a block post with media, keeping every non-text block byte-for-byte`.
- **The writer (or the humanize or self-review pass) drops or duplicates a token.** Expected:
  - When review or humanize breaks the tokens, HUI falls back to the previous stage's HTML.
  - When the draft itself breaks them, HUI retries the draft once, then the article fails with the generic copy and nothing is written.
  - The connector refuses any write whose pieces differ.
  - Tests: Task 5 `falls back when the review step loses a token` and Task 2 `refuses a rewrite that drops a locked piece`.
- **The owner edits the post in WordPress between drafting and approval.** Expected: the item goes `stale`, the article returns to `ready` with `REWRITE_STALE`, and Rebuild redrafts from the live post. Test: Task 6 `a post edited after drafting goes stale and the article offers Rebuild`.
- **Undo after the owner edited the rewritten post.** Expected: nothing is overwritten. The item stays applied with the queue's existing "Changed since HUI applied it; not undone." message, and the article stays published. Test: Task 6 `undo refuses when the live post changed`.
- **A rewrite on HUI's free key hits Google's free-tier rate limit mid-run** (draft, review and humanize back to back).
  Expected: the step waits and retries, and the article finishes. It fails with the generic copy only after the retries
  run out, and the rate-limited attempts are not charged to the budget. Test: Task 0
  `waits and retries when the provider rate-limits, without charging the refused attempts`.
- **A small section edit is pending for the same post when the rewrite is approved.** Expected: it is rejected with `REPLACED_BY_REWRITE`. While the rewrite is open, the proposer creates no new section-level items for that page. Test: Task 6 `queueing a rewrite rejects pending section items for the page` and `proposer skips page-level changes for a page with an open rewrite`.

---

### Task 0: Free-model safeguards

**Files:**
- Create: `src/lib/ai/schema-check.ts`, `src/lib/ai/schema-registry.ts`, `scripts/probe-free-model.ts`
- Modify: `src/lib/ai/run-ai-step.ts`, `package.json` (script `probe:free-model`)
- Test: `tests/lib/ai/schema-check.test.ts`, `tests/lib/ai/run-ai-step.test.ts`

**Interfaces:**
- Produces:
  - `freeModelSchemaProblems(schema: z.ZodType): string[]` in `schema-check.ts`. It converts with
    `z.toJSONSchema(schema, { io: "input" })`, walks the result, and returns one entry per `minItems`/`maxItems`, as
    `"<json path>.<keyword>"`. An empty list means the schema is safe.
  - `AI_SCHEMAS: Record<string, z.ZodType>` in `schema-registry.ts`. It lists every schema passed to `runAiStep` or
    `generateText` today: `topicSchema`; `voiceSchema`; `humanizeSchema`; `profileUpdateSchema`, `briefSchema`,
    `draftSchema`, `reviewSchema`, `seoSchema`; the nine queue schemas in `ai-prompts.ts`; the four audit schemas in
    `audit/ai-steps.ts`. Later tasks add any schema they create.
  - `RunAiStepArgs.sleep?: (ms: number) => Promise<void>`, injectable for tests; the default is `setTimeout`.
  - In `runAiStep`, a rate-limit error is `APICallError` with `statusCode === 429`, or `RetryError` whose `lastError`
    is that.
    - It is retried after `retryAfterMs(err)`: the `retry-after` header in seconds, else 20 000 ms, capped at 30 000 ms.
    - At most `RATE_LIMIT_RETRIES = 2` times per step, separate from the schema-failure `MAX_ATTEMPTS`.
    - The budget is checked before each retry.
    - A rate-limited attempt is not charged (the provider refused it).
    - After the last retry the step fails as today.

- [ ] **Step 1: Write the failing tests:**
  - `every AI schema is safe for the free model`: for each entry of `AI_SCHEMAS`, `freeModelSchemaProblems` is `[]`.
  - `flags a bounded array of objects`:
    `freeModelSchemaProblems(z.object({ a: z.array(z.object({ b: z.string() })).max(40) }))` equals
    `["/properties/a.maxItems"]`.
  - `allows numeric bounds and minLength`: `z.object({ n: z.number().min(0).max(1), s: z.string().min(1) })` gives `[]`.
  - `waits and retries when the provider rate-limits, without charging the refused attempts`. The injected `generate`
    throws a 429 `APICallError` with header `retry-after: 7` once, then succeeds. Expect `status: "ok"`, `sleep` called
    once with `7000`, and budget spent equal to the success's usage only.
  - `gives up after RATE_LIMIT_RETRIES`: three 429s give `status: "failed"` and `sleep` called twice with `20000`.
- [ ] **Step 2: Run them and see them fail:** `pnpm vitest run tests/lib/ai/schema-check.test.ts tests/lib/ai/run-ai-step.test.ts`.
  Expected: FAIL (module not found, no retry).
- [ ] **Step 3: Implement `schema-check.ts`, `schema-registry.ts` and the retry in `run-ai-step.ts`.**
- [ ] **Step 4: Write `scripts/probe-free-model.ts`.**
  - It reads `getFreeTierConfig(process.env)` and sends each `AI_SCHEMAS` entry one at a time, 5 s apart, with a short
    fixed prompt and `maxOutputTokens: 3000`.
  - It prints `OK <name>` or `FAIL <name> <message>`, with key-like strings (`AQ.`, `AIza`, `sk-`) masked, and exits 1
    on any FAIL.
  - Add `"probe:free-model": "tsx scripts/probe-free-model.ts"`.
  - It is not part of the test suite: it calls the real API.
- [ ] **Step 5: Run the tests:** same command as Step 2, PASS. Then `npx tsc --noEmit -p .` and `npx eslint src/lib/ai scripts --quiet`.
- [ ] **Step 6: Run the probe:** `set -a; . ./.env.worker.local; set +a; pnpm probe:free-model`. Expected: every line
  `OK`, exit 0.
- [ ] **Step 7: Commit:** `git commit -m "feat(ai): free-model schema check, probe and rate-limit retry"`

---

### Task 1: The keep-token module

**Files:**
- Create: `src/lib/rewrite/keep.ts`
- Test: `tests/lib/rewrite/keep.test.ts`

**Interfaces:**
- Consumes: `sanitizeSectionHtml` (`connectors/sanitize.ts`), `normalizeValue` (`connectors/values.ts`, use type `"content_edit"` for HTML comparison).
- Produces:
  ```ts
  export type ContentFormat = "html" | "blocks" | "markdown";
  export const KEEP_TOKEN_RE: RegExp;                        // /\[\[keep:(\d+)\]\]/g
  export const keepToken = (n: number) => `[[keep:${n}]]`;   // 1-based
  export function detectFormat(raw: string): ContentFormat;  // "blocks" when raw contains "<!-- wp:", else "html"
  export type Locked = { ok: true; text: string; pieces: string[] } | { ok: false; reason: "unsupported_format" };
  export function lockContent(raw: string, format: ContentFormat): Locked;
  export type Unlocked = { ok: true; raw: string } | { ok: false; reason: "missing_token" | "duplicate_token" | "unknown_token" | "unsafe_text" };
  export function unlockContent(html: string, pieces: string[], format: ContentFormat): Unlocked;
  export function tokensIntact(html: string, count: number): boolean;   // each 1..count exactly once, no others
  export type RewriteCheck = { ok: true } | { ok: false; reason: "pieces_differ" | "unsafe_text" | "unsupported_format" };
  export function checkRewrite(beforeRaw: string, afterRaw: string, format: ContentFormat): RewriteCheck;
  export type Rewritable = { ok: true } | { ok: false; reason: "page_builder" | "mostly_locked" | "unsupported_format" };
  export function rewritable(raw: string, format: ContentFormat, renderedWordCount: number | null): Rewritable;
  ```

**Rules:**
- **Units.**
  - `html`: the top-level nodes of the content, with consecutive inline nodes and text grouped into one unit.
  - `blocks`: the top-level Gutenberg blocks, delimiter comment to closing comment, with inner blocks included. Whitespace between blocks is kept with the following unit.
- **Text units** are given to the writer. A unit is a text unit when:
  - (`html`) it is a `p`, `h2`, `h3`, `ul` or `ol` element whose `sanitizeSectionHtml` output normalizes equal to itself, and it contains no shortcode (`/\[[a-z_][\w-]*[^\]]*\]/i`)
  - (`blocks`) it is a `core/paragraph`, `core/heading` (level 2 or 3), or `core/list` with `core/list-item` children, its attributes are only `level` and/or `ordered`, and its inner HTML meets the `html` rule
  - For a text unit, `text` gets its inner HTML with the delimiters dropped.
- **Locked units.** Every other unit (whitespace-only units are dropped, not locked) becomes `<p>[[keep:N]]</p>` in `text`, and `pieces[N-1]` is the unit's exact source string.
- **`unlockContent`:**
  - Validate the tokens with `tokensIntact`.
  - Check that the HTML with every `<p>[[keep:N]]</p>` (or bare `[[keep:N]]`) removed passes `sanitizeSectionHtml` unchanged. Otherwise return `unsafe_text`.
  - Then emit units in order. Each token is replaced by its piece.
  - Each writer `p`, `h2`, `h3`, `ul` or `ol` is emitted as-is (`html`), or wrapped in its core block delimiters (`blocks`). Headings get `{"level":3}` only for `h3`, `ol` gets `{"ordered":true}`, and list items are wrapped as `core/list-item` inner blocks, the WordPress ≥ 6.1 shape.
  - Units are joined with `"\n\n"`.
- **`checkRewrite`:** lock both sides. The sorted `pieces` arrays must be equal. The after side's text, with tokens removed, must pass `sanitizeSectionHtml` unchanged. The check is symmetric, so the same call guards both apply and undo.
- **`rewritable`:**
  - It returns `page_builder` when `raw` matches any of `\[et_pb_`, `\[vc_`, `\[fusion_`, `class="[^"]*elementor`, `data-elementor`, `<!-- wp:kadence/rowlayout`. It also returns `page_builder` when `renderedWordCount` is known, is at least 200, and the unlocked text's word count is under 30% of it.
  - It returns `mostly_locked` when the unlocked text has under 150 words.

- [ ] **Step 1: Write the failing tests** (`keep.test.ts`):
  - `locks images, figures, tables, iframes and shortcode paragraphs in classic HTML`: the pieces are the exact source strings, and `text` contains `<p>[[keep:1]]</p>`.
  - `round-trips a block post with media, keeping every non-text block byte-for-byte`: a fixture has a heading, paragraphs, `core/image`, `core/gallery`, `core/embed`, a custom `acme/cta` block and a `core/paragraph` with a `className` attribute. With `unlockContent(text, pieces)` and no edit, the output equals the input up to whitespace between blocks, and every piece appears verbatim.
  - `wraps writer HTML as core blocks in a block post`: `<h3>x</h3><ol><li>a</li></ol>` gives `<!-- wp:heading {"level":3} -->`, a `<!-- wp:list {"ordered":true} -->` with `<!-- wp:list-item -->` children.
  - `unlock refuses missing, duplicate and unknown tokens` (three cases, with the reasons).
  - `unlock refuses writer HTML the sanitizer would change` (`<img src=x>` in the writer's HTML gives `unsafe_text`).
  - `checkRewrite refuses a rewrite that drops, adds or alters a locked piece` (three cases) and passes for a reorder of pieces plus new text.
  - `checkRewrite is symmetric` (before/after swapped also passes).
  - `rewritable flags page builders and mostly-locked posts` (an Elementor fixture, a 2,000-rendered vs 300-raw-word case, and a 100-word post).
  - `markdown is unsupported for now`.
- [ ] **Step 2: Run them and see them fail:** `pnpm vitest run tests/lib/rewrite/keep.test.ts` gives FAIL (module missing).
- [ ] **Step 3: Implement `keep.ts`** per the rules above. Use cheerio (`load(raw, null, false)`) for `html` units. For `blocks`, use a delimiter scanner (`<!-- wp:name {json}? /?-->` and `<!-- /wp:name -->`) that tracks nesting depth. Don't rely on cheerio here, because it drops comments.
- [ ] **Step 4: Run the tests:** same command, PASS. Then `pnpm typecheck`, and eslint on the new files.
- [ ] **Step 5: Commit:** `git commit -m "feat(rewrite): keep-token locking for post rewrites"`

---

### Task 2: The `post_rewrite` change type

**Files:**
- Modify:
  - `src/lib/queue/types.ts` (`CHANGE_TYPES`, `CHANGE_TYPE_LABEL`, `NEVER_AUTO`)
  - `src/lib/connectors/values.ts` (`normalizeValue`)
  - `src/lib/connectors/wordpress.ts` (`CORE_TYPES`, `read`, `write`)
  - `src/lib/connectors/manual.ts`, if its `supports` enumerates types
  - `src/components/site/queue-item.tsx`
  - `src/lib/queue/items.ts` (`checkEditedValue` / `sanitizeEditedValue`)
- Test: `tests/lib/connectors/wordpress.test.ts` (follow its fake WP client), `tests/lib/connectors/values.test.ts`, `tests/components/queue-item.test.tsx`, `tests/lib/queue/items.test.ts`

**Interfaces:**
- Consumes: Task 1 (`checkRewrite`, `detectFormat`).
- Produces:
  - The change type `"post_rewrite"`, with label `"Post rewrite"`. It is in `NEVER_AUTO` and is page-level.
  - `normalizeValue("post_rewrite", raw)`: CRLF becomes LF, then trim, with nothing else changed.
  - WordPress `read("post_rewrite", t)` returns `{ ok: true, value: post.content }`.
  - WordPress `write("post_rewrite", t, value)`:
    - Refuse an empty value.
    - Fetch the live post. Refuse with `"HUI's rewrite doesn't keep this post's images and embeds exactly, so it wasn't written."` when `checkRewrite(post.content, value, detectFormat(post.content))` fails.
    - Otherwise save `{ content: value }` and verify with `sameLines`. On a mismatch, restore the old content, as `writeContent` does.
  - Queue item UI: a `post_rewrite` item shows its reason and a link "Review the rewrite" to `/sites/{siteId}/articles/{articleId}`. The `articleId` comes from the item's `findingCode`, set to `article:<id>` (Task 6). The item has no inline value, no diff and no Edit.
  - Edited values for `post_rewrite` are refused (`invalid`): the owner edits on the article page instead.

- [ ] **Step 1: Write the failing tests:**
  - `post_rewrite reads the raw content`.
  - `writes a rewrite that keeps every locked piece and verifies it`.
  - `refuses a rewrite that drops a locked piece` (nothing is saved).
  - `restores the old content when WordPress saves something different`.
  - `undo writes the original back` (`write` with the pre-change value passes `checkRewrite`).
  - `normalizeValue keeps post_rewrite content exact apart from line endings and outer whitespace`.
  - `post_rewrite is never auto`.
  - `capabilitiesFor` includes `post_rewrite` for a connected site with core REST.
  - `queue item for post_rewrite links to the article and has no Edit`.
  - `checkEditedValue("post_rewrite", …)` returns `invalid`.
- [ ] **Step 2: Run and see them fail:** `pnpm vitest run tests/lib/connectors tests/lib/queue/items.test.ts tests/components/queue-item.test.tsx`
- [ ] **Step 3: Implement it.** Add `post_rewrite` to `CORE_TYPES`; it needs core REST only. In `write`, route it before the `CONTENT_TYPES` branch.
- [ ] **Step 4: Run the tests:** same command, PASS. Then typecheck and lint.
- [ ] **Step 5: Commit:** `git commit -m "feat(queue): post_rewrite change type, guarded by the keep check"`

---

### Task 3: Schema: revise articles

**Files:**
- Modify: `src/lib/db/schema.ts` (`articles`), `src/lib/articles/types.ts`
- Create: `drizzle/0024_revise_articles.sql`, using `pnpm db:generate --name revise_articles`. 0019 is main's `ai_auto_models`, 0020 to 0022 are the Shopify connector's (plan 11) and 0023 is reserved by plan 11b (`shopify_plan_sync`), so 0024 is the next free number; if another migration lands first, take the next free one after it. Always generate it with drizzle-kit (never hand-write the file or copy an old journal entry), so its journal `when` is later than the newest entry's: drizzle's migrator skips a migration whose `when` is older than the newest one applied.
- Test: `tests/lib/articles/types.test.ts` (or `schema.test.ts` beside it)

**Interfaces:**
- Produces:
  - `articles.kind text not null default 'new'` (`ARTICLE_KINDS = ["new", "revise"] as const`, `ArticleKind`)
  - `articles.target jsonb null` (a `ChangeTarget`: the resolved post)
  - `articles.target_url text null`
  - `articles.base_content text null` (the raw content when drafting started)
  - `articles.base_format text null` (`ContentFormat`)
  - `articles.base_title text null`
  - `articles.change_item_id uuid null` (references `change_items.id`)

- [ ] **Step 1: Write the failing test:** a revise row round-trips all the columns, and an existing-style insert defaults `kind` to `new`.
- [ ] **Step 2: Run it and see it fail:** `pnpm vitest run tests/lib/articles/types.test.ts`
- [ ] **Step 3: Add the columns and generate the migration.** Check that the SQL has only `ADD COLUMN`s and the FK.
- [ ] **Step 4: Run the tests:** `pnpm vitest run tests/lib/articles` gives PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(articles): columns for revise articles"`

---

### Task 4: Starting a rewrite from an improve topic

**Files:**
- Modify:
  - `src/lib/articles/items.ts` (`startArticle`, `StartResult`)
  - `src/app/(app)/sites/[siteId]/articles/actions.ts` (`writeArticleAction`)
  - `src/lib/dashboard/topics.ts` (`TopicsView`)
  - `src/components/site/topic-row.tsx`
  - `src/components/site/topics-content.tsx` (flash)
  - `src/lib/articles/copy.ts` (remove `IMPROVE_NOT_YET_COPY` and its uses; add the copy constants from Global Constraints)
- Test: `tests/lib/articles/items.test.ts`, `tests/lib/dashboard/topics.test.ts`, `tests/components/topic-row.test.tsx`, `tests/app/articles-actions.test.ts*`

**Interfaces:**
- Consumes: Task 3 columns; `connectorForSite` (`connectors/registry.ts`).
- Produces:
  - `startArticle` no longer refuses improve topics. For `kind = 'improve'` it creates the article with `kind: "revise"` and `targetUrl: topic.targetUrl`. All other behavior (cap, exists, accepted) is unchanged. Remove `"improve"` from `StartResult`.
  - `siteCanRewrite(db, siteId): Promise<boolean>`, in `src/lib/articles/revise.ts` (new file). It is true when `connector.supports("post_rewrite")`, whatever the platform. It is cheap: no network, from the stored connection.
  - `TopicsView.canRewrite: boolean`.
  - `writeArticleAction`: for an improve topic when `!siteCanRewrite`, flash `connect_to_rewrite` (renders `CONNECT_TO_REWRITE`).
  - Topic row, accepted improve topic with no article: a "Write rewrite" button (`writeArticleAction`) when `canRewrite`; otherwise `CONNECT_TO_REWRITE` as muted text.

- [ ] **Step 1: Write the failing tests:**
  - `startArticle creates a revise article for an improve topic` (`kind`, `targetUrl`, and it counts toward the cap like the others).
  - `writeArticleAction refuses an improve topic without a rewrite-capable connection` (flash).
  - The topic row shows "Write rewrite" when `canRewrite`, and the connect copy otherwise.
  - Autopilot still skips improve topics (the existing test stays green).
- [ ] **Step 2: Run and see them fail:** `pnpm vitest run tests/lib/articles/items.test.ts tests/lib/dashboard tests/components/topic-row.test.tsx tests/app`
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run the tests:** same command, PASS. Then typecheck and lint.
- [ ] **Step 5: Commit:** `git commit -m "feat(articles): accept-to-rewrite starts a revise article"`

---

### Task 5: The writer's revise mode

**Files:**
- Modify:
  - `src/lib/articles/write.ts` (`WriteContext`, `writeArticle`, `WriteOutcome`)
  - `src/lib/articles/prompts.ts` (brief, draft, review and SEO prompts)
  - `src/lib/articles/humanize.ts` (token guard)
  - `src/trigger/write-article.ts` (connector into the writer)
  - `src/lib/articles/revise.ts`
- Test: `tests/lib/articles/write.test.ts`, `tests/lib/articles/revise.test.ts`, `tests/lib/articles/write-task.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 3, 4. Also the latest crawl snapshot's `wordCount` for the target URL (matched with `samePageKey`), and the current-window GSC position for the target and query (same lookup as `dashboard/topics.ts`; extract a shared helper `bestPosition(rows, targetUrl, query)` into `src/lib/topics/position.ts` and use it in both places).
- Produces:
  - `loadRevisionBase(db, connector, article): Promise<{ ok: true; target: ChangeTarget; raw: string; format: ContentFormat; title: string | null; locked: { text: string; pieces: string[] } } | { ok: false; error: string }>` in `revise.ts`:
    - It resolves `targetUrl` with `connector.resolve`. Unmapped, or `!supports("post_rewrite", target)`, gives `REWRITE_NOT_FOUND`.
    - It reads `post_rewrite`. A failed read gives `REWRITE_NOT_FOUND`.
    - `rewritable` gives `REWRITE_PAGE_BUILDER` or `REWRITE_MOSTLY_LOCKED`.
    - On success it locks the content.
    - The write task calls it before `writeArticle` for revise articles. It stores `target`, `baseContent`, `baseFormat` and `baseTitle` on the article, or marks the article failed with that error. It runs on every (re)write, so Rebuild always starts from the live post.
  - `WriteContext.revise: { url: string; currentHtml: string; tokenCount: number; position: number | null } | null` (`currentHtml` is the locked text).
  - **Prompts** when `revise` is set:
    - The brief prompt includes the current article in a `<current>` block, marked untrusted like the other site data. Add these instructions verbatim:
      - "Rewrite this existing article so it ranks for the target query."
      - "Keep its facts, the owner's own stories and examples, and its internal links."
      - "Fill the gaps the reason names."
      - "Every [[keep:N]] marker stands for an image, embed or block that must stay. Keep each marker exactly once, alone in its own paragraph. You may move markers."
    - The draft and review prompts repeat the marker rule.
    - The SEO pass still returns a title and meta description. They're used only for the separate items in Task 6, never as the post title or slug.
  - **Token guards in `writeArticle`** for revise:
    - A draft without intact tokens is retried once, then the step stops with `"failed"`.
    - The humanize and review results are kept only when `tokensIntact(html, tokenCount)`. Otherwise HUI keeps the previous stage's HTML. This extends the `rewriteProblem` fallback.
    - The final `html` is stored with tokens. The raw content is rebuilt at approve time from `baseContent` (Task 6), so the pieces are never stored twice.
  - **Interview:** a revise article skips the interview: `startArticle` creates it as `queued`, whatever the site's interview setting.
  - **Schemas:** revise mode reuses `briefSchema`, `draftSchema`, `reviewSchema` and `seoSchema`. Any schema this task
    adds goes into `AI_SCHEMAS` (Task 0) and must pass `freeModelSchemaProblems`.
  - **Models:** revise uses `loadProviderConfig(db, accountId, "writer")` exactly like a new article: the owner's
    writer model, Opus 5.5 under Optimize, or the free Google model on HUI's key.

- [ ] **Step 1: Write the failing tests:**
  - `loadRevisionBase locks a WordPress post and records target, format and title`.
  - `loadRevisionBase refuses a page-builder post with the fixed copy`.
  - `loadRevisionBase refuses an unmapped URL`.
  - `briefPrompt for a revise article includes the current text and the marker rule`.
  - `retries a draft that loses a token, then fails`.
  - `falls back when the review step loses a token`.
  - `a revise article's stored html keeps every token`.
  - `revise articles skip the interview`.
  - `write task stores the base and fails the article with REWRITE_PAGE_BUILDER`.
  - `bestPosition` unit tests: moved from the dashboard tests, and still green there.
- [ ] **Step 2: Run and see them fail:** `pnpm vitest run tests/lib/articles tests/lib/dashboard`
- [ ] **Step 3: Implement it.** Pass the connector into the write task with the `connectorFor` injection pattern used in `dashboard/article.ts`, so tests inject a fake.
- [ ] **Step 4: Run the tests:** same command, PASS. Then typecheck and lint.
- [ ] **Step 5: Commit:** `git commit -m "feat(articles): revise mode drafts a rewrite of the live post"`

---

### Task 6: Approve queues the rewrite; results flow back; small edits pause

**Files:**
- Modify:
  - `src/lib/articles/revise.ts`
  - `src/app/(app)/sites/[siteId]/articles/[articleId]/actions.ts` (`approve`, plus new `undoRewrite`)
  - `src/trigger/change-item.ts` (sync after apply/undo)
  - `src/lib/queue/propose.ts` (`store` skips locked pages)
- Test: `tests/lib/articles/revise.test.ts`, `tests/trigger/change-item.test.ts` (or wherever the change-item task test lives), `tests/lib/queue/propose.test.ts`, `tests/app/article-actions.test.ts*`

**Interfaces:**
- Consumes: Tasks 1–5; `enqueueChangeItem`, `requestUndo`, `upsertProposal`, `targetKey`.
- Produces:
  - `queueRewrite(db, siteId, articleId, now): Promise<{ ok: true; itemId: string } | { ok: false; reason: "not_ready" | "tokens" }>`, in one transaction:
    - The article must be `kind = 'revise'`, `status = 'ready'` and have a base.
    - Build `raw` with `unlockContent(article.html, lockContent(baseContent, baseFormat).pieces, baseFormat)`. A failure gives `tokens`.
    - Insert a `change_items` row:
      - `type: "post_rewrite"`, `status: "approved"`, `mode: "wordpress"`, `auto: false`
      - `target`: the article's target; `targetKey: targetKey(target, "post_rewrite")`
      - `currentValue: baseContent`, `proposedValue: raw`
      - `reason`: "Rewrite of <path> for “<targetQuery>”."
      - `findingCode: "article:<id>"`
      - `approvedAt: now`
    - Reject pending items of any page-level type whose `targetKey` starts with `` `${objectType}:${objectId}` ``, with `error: REPLACED_BY_REWRITE`.
    - Set the article to `status: 'publishing'` with `changeItemId`.
    - After commit, the caller enqueues the apply. If the hand-off fails, use the same rollback as `autoApprove`: the item is deleted and the article goes back to `ready`.
    - Then `upsertProposal` pending `seo_title` and `meta_description` items from the SEO pass. A failure to read their current values skips them silently.
  - `syncRevisionFromItem(db, itemId): Promise<void>`, called by the change-item task after every apply or undo result. For the article with `changeItemId = itemId`:
    - `applied` → `published`, with `wpPostUrl` set to the target URL and `publishNote: null`.
    - `stale` → `ready`, with `error: REWRITE_STALE`.
    - `failed` → `ready`, with `error` = the item's (already scrubbed) error.
    - `pending`, when paused → `ready`, with the item's error.
    - `rolled_back` → `ready`, with `publishNote: REWRITE_UNDONE` and `changeItemId: null`.
    - An `applied` item whose undo was refused leaves the article `published`.
  - `approve` action: for a revise article it calls `queueRewrite` and not `startPublishing`.
  - `undoRewrite(siteId, articleId)` action: `requestUndo(changeItemId)`, then enqueue the undo.
  - Rebuild (existing `rewrite` action) works for revise articles in `ready` with `REWRITE_STALE`. It re-runs the write task, which reloads the live base (Task 5).
  - `lockedPages(db, siteId): Promise<Set<string>>` (`samePageKey`s): every improve topic with `status = 'accepted'` whose article is absent, or whose article is not `published` and has no `changeItemId` in `applied`. In `proposeChanges`, `store()` skips page-level types whose `samePageKey(target.url)` is in the set. Site-level types are unaffected.

- [ ] **Step 1: Write the failing tests:**
  - `queueRewrite creates one approved post_rewrite item from the base and the edited html`.
  - `queueing a rewrite rejects pending section items for the page`, and leaves items for other pages alone.
  - `queueRewrite refuses an article whose tokens were broken by an owner edit` (`saveEdits` must also refuse such edits: add that test to the actions tests).
  - `hand-off failure puts the article back to ready and removes the item`.
  - Sync, through the change-item task with a fake connector:
    - `applied → published`
    - `a post edited after drafting goes stale and the article offers Rebuild`
    - `failed → ready with the item's error`
    - `rolled_back → ready with REWRITE_UNDONE`
    - `undo refuses when the live post changed`: the item stays applied and the article stays published.
  - `proposer skips page-level changes for a page with an open rewrite` and still proposes for other pages and site-wide types.
  - `seo_title and meta_description proposals are queued pending after approve`.
- [ ] **Step 2: Run and see them fail:** `pnpm vitest run tests/lib/articles tests/lib/queue tests/trigger tests/app`
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run the tests:** same command, PASS. Then typecheck and lint.
- [ ] **Step 5: Commit:** `git commit -m "feat(articles): approve queues the rewrite; queue results flow back; open rewrites pause small edits"`

---

### Task 7: Reviewing a rewrite on the article page

**Files:**
- Modify:
  - `src/lib/dashboard/article.ts` (`ArticleView`)
  - `src/components/site/article-review.tsx`
  - `src/app/(app)/sites/[siteId]/articles/[articleId]/page.tsx`
  - `src/lib/articles/copy.ts`
- Test: `tests/components/article-review.test.tsx`, `tests/lib/dashboard/article.test.ts`

**Interfaces:**
- Consumes: Tasks 3, 5, 6.
- Produces:
  - `ArticleView.revise`:
    ```ts
    revise: {
      targetUrl: string;            // http(s) only, else null for the whole object
      currentHtml: string;          // lockContent(baseContent).text, sanitized for display
      itemStatus: ChangeStatus | null;
    } | null
    ```
  - Display: tokens in both versions render as a muted chip, "Image or embed kept as is". They're never rendered from the raw piece.
  - The review page shows:
    - A header line: "Rewrite of <path>", linked (http(s) only, new tab, `rel="noopener noreferrer"`).
    - A "Current / Rewrite" toggle, a two-button segmented control that defaults to Rewrite, accessible with `aria-pressed`. It works without JavaScript: both panels are rendered, and the toggle switches visibility via a query param.
    - The approve button labelled "Approve and replace on site".
    - While `publishing`: "Replacing the post on your site…".
    - When `published` with an applied item: an "Undo" button (`undoRewrite`).
    - The existing error and note lines (`REWRITE_STALE` with Rebuild, `REWRITE_UNDONE`).
  - Slug and category fields are hidden for revise articles: the rewrite never changes them. Title and meta stay editable and feed the separate items.

- [ ] **Step 1: Write the failing tests:**
  - `loadArticleView` returns `revise` for a revise article with tokens kept in `currentHtml`.
  - Its `targetUrl` is null for a non-http URL.
  - Review:
    - renders the "Rewrite of" link, the toggle, chips for tokens and "Approve and replace on site"
    - has no slug or category fields
    - shows Undo when published with an applied item
    - shows Rebuild with `REWRITE_STALE` when stale
- [ ] **Step 2: Run and see them fail:** `pnpm vitest run tests/components/article-review.test.tsx tests/lib/dashboard`
- [ ] **Step 3: Implement it**, following the existing review layout and Badge/tone patterns.
- [ ] **Step 4: Run the full checks:** `pnpm vitest run` (about 20 minutes), `pnpm typecheck` and `pnpm lint`, all passing.
- [ ] **Step 5: Commit:** `git commit -m "feat(articles): review a rewrite beside the current page, with undo"`

---

## Before shipping

- [ ] `pnpm probe:free-model` passes against the production `HUI_FREE_MODEL` (Task 0, Step 6), run after Task 7.
- [ ] Any migration this plan adds (Task 3) is applied to production with `pnpm db:migrate` **before** the push to main and
  before the worker deploy. Both the web app and the worker read `articles`. On 2026-12-16 a pushed schema change
  without its migration broke every AI key lookup until it was applied.
- [ ] Deploy the worker (`docs/runbook-deploy.md`) and push to main.
- [ ] On coffeeinformer.com: write the accepted improve topic, review it beside the live page, approve, check the post
  in WordPress, then Undo and check the old version is back.
