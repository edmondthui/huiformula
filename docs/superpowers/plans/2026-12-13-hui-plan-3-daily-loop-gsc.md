# HUI Plan 3: Daily Loop + Search Console Data Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every enabled site is re-checked once a day at its local hour. Changes are diffed against yesterday, Search Console data is pulled when connected, the score is refreshed, and a daily readout is written. HUI's cost per site stays at a few cents a month.

**Architecture:**
- **Dispatch:** one hourly Trigger.dev dispatcher picks the sites that are due and batch-triggers a `daily-run` task for each.
- **No per-site schedules.** Trigger.dev caps schedules per project, and per-site schedules cost a schedule each.
- **Incremental crawl:** `daily-run` does a conditional crawl against each site's stored page state (`ETag` / `Last-Modified`, with `304` → reuse the stored snapshot), diffs it, runs the existing deterministic checks, and makes at most 3 Search Console API calls.
- **No AI in the daily run.** It makes zero AI calls.
- **Weekly full pass:** once a week per site, on a day spread by site id, the run does a full non-conditional crawl plus PageSpeed.

**Tech Stack:** Same as Plan 1 (Next.js 16 App Router, Drizzle + Postgres/PGlite, Trigger.dev v4.9.7, zod, cheerio, vitest), plus the Google Search Console REST API called with `fetch` (no googleapis SDK).

**Spec:** `docs/superpowers/specs/2026-12-11-mvp-design.md` (§5 crawler, §7 daily loop, §10 Google Search Console, §12 data model). Plan 1 is `docs/superpowers/plans/2026-12-11-hui-plan-1-foundation-free-audit.md`, and its ledger holds rulings R1–R26.

**Plan series note:** the series order was 1 → 2 (billing, BYOK, WordPress, approval queue) → 3. This plan runs **before Plan 2** at Edmond's request, so it defines two seams that Plan 2 fills:
- **Entitlement:** `isSiteEntitled(db, siteId)`. Until Plan 2 it returns `sites.daily_enabled`. An operator script turns sites on: dogfood first, with huiformula.com and Snack Plushies.
- **Proposals:** the readout lists regressions, quick wins and content gaps as data. Turning them into approval-queue change items with AI-written values (spec §7 steps 5–6) is Plan 2's and Plan 4's job, because it needs the customer's key and `change_items`.

## Cost model (why the design looks like this)

Profit per site = subscription − HUI-paid cost. AI is on the customer's key (BYOK) and the daily loop uses none, so HUI's cost is compute, database, email and free-quota Google APIs. Daily levers, most important first:

| Cost driver | Naive design | This plan | Mechanism |
|---|---|---|---|
| Database storage | ~100 page snapshots/day/site (~1 MB) kept per run | Only changed fields stored; one current snapshot per URL | `page_state` (latest per URL) + `page_changes` rows; prune old audit snapshots (Task 10) |
| Compute (Trigger.dev bills wall time) | full 100-page crawl daily (~2–3 min) | conditional GETs, 304s skip download+parse; full crawl weekly | Tasks 2, 6 |
| Schedules | one per site | one hourly dispatcher | Task 7 |
| Search Console API | per-day × query × page pulls | 3 calls/run: daily totals since last stored date, current 28d window, previous 28d window | Task 4 |
| PageSpeed (25k/day free quota) | 5 calls/site/day | 5 calls/site/week | Task 6 |
| Email (Resend free: 100/day, 3,000/month) | daily readout email | email only on a high/critical regression or a new failure streak; max 1/site/day | Task 8 |
| AI tokens | daily AI review | zero in the daily run | enforced by test (Task 6) |

**Target:** ≤ $0.10 HUI-paid infrastructure per site per month at 100 pages. Task 10 adds `runs.usage` telemetry and `scripts/cost-report.ts`, so the real number is measured, not guessed. Unit prices come from env (`COST_TRIGGER_USD_PER_SEC`, `COST_DB_USD_PER_GB_MONTH`), and the owner sets them from their Trigger.dev and Neon plans.

## Global Constraints

- Product name in UI copy: **HUI**. Never "SEO God".
- **No Google SERP scraping.** Ranking data comes only from Search Console.
- **Data honesty:**
  - A metric that was not measured is `null` and is shown as "Not measured" with a reason. It is never `0`.
  - A score using carried-over categories says which categories and from which audit date.
  - Missing Search Console data is "No Search Console data", not zero clicks.
- **Secrets** (Google refresh/access tokens, client secret) are never logged, never returned to the client, never put in errors. They are encrypted at rest with `encryptSecret` (`src/lib/crypto/secrets.ts`). Errors pass through `sanitizeError`.
- **Crawl defaults** (unchanged): 3 redirect hops, 30s timeout, concurrency 5, 1s delay per host, robots.txt respected, sitemap first, **100 pages** cap for daily runs.
- **The daily run makes zero AI calls.** Its `runs.token_budget` is `0`.
- **Search Console scope:** `https://www.googleapis.com/auth/webmasters.readonly` only. Until Google verifies the app, GSC connect works only for emails in env `HUI_GSC_BETA_EMAILS` (comma-separated). Everyone else sees "Search Console: coming soon", and the loop runs without GSC.
- **Missed run:** a site whose last successful daily run is more than **48h** old shows a warning with the last failure reason.
- **Score weights** (unchanged): technical 22, content 23, onPage 20, schema 10, performance 10, aiReadiness 10, images 5.
- Every Trigger task that touches a run row uses the claim pattern from `src/lib/audit/pipeline.ts`: only the claimer writes, and a succeeded run is never touched.
- End every commit message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Sites that send no `ETag`/`Last-Modified`** (most small sites): every page is re-downloaded, but unchanged content (same `contentHash`) must produce **no** change rows and no "changed" noise. *Test in Task 3.*
2. **Pages missing from today's crawl only because of the page cap, a fetch error or robots**: these must not be reported as "removed pages". A page is "removed" only when it returned 404/410, or when it is absent from the sitemap and from all links on a full crawl. *Test in Task 3.*
3. **A new or low-traffic Search Console property with zero rows**: the readout says "No Search Console data yet". Quick wins and gaps are empty, not computed from zeros. *Test in Task 4.*
4. **A revoked Google grant** (`invalid_grant` on token refresh): the run still succeeds without GSC. The readout marks GSC "Not measured: Search Console access was revoked", the connection is flagged, and the owner is emailed once. *Test in Tasks 6 and 8.*
5. **Time zones, DST and a skipped dispatcher hour**: each site gets exactly one daily run per local date, run at the first dispatcher tick at or after its local hour. If ticks were missed, it catches up later that same local date. *Test in Task 7.*

---

### Task 1: Schema for daily runs, page state, readouts and Search Console

**Files:**
- Modify: `src/lib/db/schema.ts`
- Create: `drizzle/0009_daily_loop.sql` (generate with `pnpm db:generate --name daily_loop`)
- Test: `tests/lib/db/daily-schema.test.ts`

**Interfaces:**
- Produces (all in `src/lib/db/schema.ts`):
  - `RunType = "audit" | "daily"`.
  - `runs` gains:
    - `localDate: date("local_date", { mode: "string" })` (nullable);
    - `full: boolean("full").notNull().default(false)`;
    - `usage: jsonb("usage").$type<RunUsage | null>()`;
    - a partial unique index `runs_daily_site_date_uq` on `(site_id, local_date)` where `type = 'daily'`.
  - `export interface RunUsage { fetches: number; notModified: number; bytes: number; gscCalls: number; psiCalls: number; emails: number; durationMs: number }`.
  - `sites` gains:
    - `dailyEnabled boolean not null default false`;
    - `timezone text not null default 'UTC'` (IANA);
    - `dailyHour integer not null default 5`;
    - `lastDailySuccessAt timestamptz`;
    - `dailyFailureNotifiedAt timestamptz`.
  - `pageState`: table `page_state` with columns `id, siteId, url, snapshot jsonb (PageSnapshot), etag text, lastModified text, contentHash text, lastStatus integer, firstSeenAt, lastSeenAt`, and a unique index `(site_id, url)`.
  - `pageChanges`: table `page_changes` with columns `id, runId, siteId, url, kind text ($type<ChangeKind>), before jsonb, after jsonb, regression boolean, createdAt`, and an index `(site_id, created_at)`.
  - `dailyReadouts`: table `daily_readouts` with columns `id, runId unique, siteId, data jsonb ($type<DailyReadout>), createdAt`. `DailyReadout` is defined in Task 6. For now import it as a type from `src/lib/daily/readout-types.ts` and create that file with the interface from Task 6's Interfaces block.
  - `gscConnections`: table `gsc_connections` with columns `id, siteId unique, accountId, googleEmail, property text null, refreshTokenEnc, status text ('active'|'revoked'|'error'), lastError text null, connectedAt, revokedNotifiedAt timestamptz null`.
  - `gscDailyTotals`: table `gsc_daily_totals` with columns `siteId, date (date string), clicks integer, impressions integer, ctr real, position real`, and a unique index `(site_id, date)`.
  - `gscWindows`: table `gsc_windows` with columns `siteId, window text ('current'|'previous'), startDate, endDate, rows jsonb ($type<GscRow[]>), fetchedAt`, and a unique index `(site_id, window)`. `GscRow` is `{ query: string; page: string; clicks: number; impressions: number; ctr: number; position: number }`, exported from schema.
- `ChangeKind` (exported) = `"new_page" | "removed_page" | "status_changed" | "title_changed" | "meta_changed" | "canonical_changed" | "noindex_added" | "noindex_removed" | "h1_changed" | "word_count_drop" | "jsonld_broken" | "content_changed"`.

- [ ] **Step 1: Write the failing test.** `tests/lib/db/daily-schema.test.ts` uses `createTestDb()`. It checks three things:
  1. Inserting two `type:'daily'` runs for the same site and `localDate` throws.
  2. Two `type:'audit'` runs with null `localDate` both insert.
  3. `page_state` rejects a duplicate `(siteId, url)`.
- [ ] **Step 2:** Run `pnpm vitest run tests/lib/db/daily-schema.test.ts`. Expected: FAIL (the columns don't exist).
- [ ] **Step 3:** Add the schema, then run `pnpm db:generate --name daily_loop`. Check that the SQL is additive only: new tables, nullable columns or columns with defaults, and the partial unique index.
- [ ] **Step 4:** Re-run the test. Expected: PASS. Then run `pnpm typecheck`.
- [ ] **Step 5:** Commit `feat(db): daily-loop, page state, readout and Search Console tables (0009)`.

### Task 2: Conditional crawl and crawl stats

**Files:**
- Modify: `src/lib/crawl/crawler.ts`
- Test: `tests/lib/crawl/conditional.test.ts`

**Interfaces:**
- Consumes: `CrawlOptions`, `CrawlResult`, `PageSnapshot` (existing).
- Produces:
  - `CrawlOptions.previous?: ReadonlyMap<string, { etag: string | null; lastModified: string | null; snapshot: PageSnapshot }>`. Keys are canonical URLs. It is consulted only when `conditional: true`.
  - `CrawlOptions.conditional?: boolean`, default `false`.
  - `CrawlResult.stats: { fetches: number; notModified: number; bytes: number }`.
  - `CrawlResult.validators: Map<string, { etag: string | null; lastModified: string | null }>`, taken from the response headers of each 2xx page fetched.
  - `CrawlResult.reused: Set<string>`: URLs whose snapshot came from `previous` because of a 304.

- [ ] **Step 1: Write failing tests** with a fake `fetchImpl`:
  - **`sends If-None-Match / If-Modified-Since only for URLs in previous when conditional`**: assert the request headers for a known URL, and assert no conditional headers for a new URL.
  - **`304 reuses the previous snapshot and still follows its internal links`**: the fake returns 304 for `/`, and the previous snapshot of `/` links to `/a`. Assert that `pages` contains the previous `/` snapshot, that `/a` was fetched, `stats.notModified === 1` and `reused.has(origin + "/")`.
  - **`304 for a URL with no previous snapshot is treated as a fetch error, not a crash`**: expect `skipped` to have `reason: "error"`.
  - **`conditional false never sends validators and counts bytes`**.
- [ ] **Step 2:** Run `pnpm vitest run tests/lib/crawl/conditional.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. On a 304, push `previous.get(url).snapshot` with its `status` field left as stored, then enqueue its `internalLinks` exactly as a parsed page would be. `bytes` is the sum of downloaded body lengths. The robots.txt and sitemap fetches always run unconditionally.
- [ ] **Step 4:** Run the new test and `pnpm vitest run tests/lib/crawl`. Expected: all PASS, with the existing crawler tests unchanged.
- [ ] **Step 5:** Commit `feat(crawl): conditional requests reuse stored snapshots on 304; crawl stats`.

### Task 3: Page state and the change diff

**Files:**
- Create: `src/lib/daily/diff.ts`, `src/lib/daily/page-state.ts`
- Test: `tests/lib/daily/diff.test.ts`, `tests/lib/daily/page-state.test.ts`

**Interfaces:**
- Consumes: `CrawlResult` (Task 2), `pageState`, `pageChanges`, `ChangeKind` (Task 1).
- Produces:
  - `export interface PageChange { url: string; kind: ChangeKind; before: unknown; after: unknown; regression: boolean }`
  - `export function diffCrawl(prev: ReadonlyMap<string, PageSnapshot>, crawl: CrawlResult, opts: { full: boolean }): PageChange[]` (pure).
  - `export async function loadPageState(db: Db, siteId: string): Promise<Map<string, { etag: string | null; lastModified: string | null; snapshot: PageSnapshot }>>`
  - `export async function savePageState(tx: Db, siteId: string, crawl: CrawlResult, changes: PageChange[], now: Date): Promise<void>`. It upserts every page in `crawl.pages`, updates `lastSeenAt`, deletes rows whose change was `removed_page`, and writes nothing for reused pages except `lastSeenAt`.
- **Diff rules:**
  - The diff compares only URLs present both in `prev` and in today's `pages` (except for `new_page` and `removed_page`).
  - When `contentHash` is equal, emit nothing for that URL.
  - `status_changed` is a regression when 2xx → 4xx/5xx.
  - `noindex_added` is a regression.
  - `title_changed` is a regression only when the new title is empty.
  - `word_count_drop` fires when the drop is ≥ 30% and the previous count was ≥ 200 words. It is a regression.
  - `jsonld_broken` fires when a block that parsed before now has `error`. It is a regression.
  - `removed_page` requires a 404/410 today, or `opts.full && url ∉ crawl.sitemap.urls && url` not linked from any of today's pages, and not in `crawl.skipped`. It is a regression.
  - `new_page` is never a regression.

- [ ] **Step 1: Write failing tests** in `diff.test.ts`, one per rule above, plus the two Review Focus cases:
  - **`same contentHash, no validators: zero changes`**
  - **`page absent because of cap/error/robots skip is not removed_page`**: put the URL in `crawl.skipped` with `reason: "cap"` and expect `[]`.
  
  `page-state.test.ts` (PGlite) covers save → load round-trips etag/lastModified/snapshot, and that a `removed_page` change deletes the row.
- [ ] **Step 2:** Run `pnpm vitest run tests/lib/daily`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `pnpm vitest run tests/lib/daily`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(daily): page state store and regression-aware crawl diff`.

### Task 4: Search Console data client and analysis

**Files:**
- Create: `src/lib/gsc/client.ts`, `src/lib/gsc/analyze.ts`
- Test: `tests/lib/gsc/client.test.ts`, `tests/lib/gsc/analyze.test.ts`

**Interfaces:**
- Consumes: `GscRow`, `gscDailyTotals`, `gscWindows` (Task 1); `FetchLike` from `src/lib/crawl/safe-fetch.ts`.
- Produces:
  - **`export class GscRevokedError extends Error {}`**: thrown on `invalid_grant`.
  - **`refreshAccessToken({ refreshToken, clientId, clientSecret, fetchImpl }): Promise<string>`**: POSTs to `https://oauth2.googleapis.com/token`.
  - **`fetchGscData({ accessToken, property, today, lastStoredDate, fetchImpl }): Promise<{ totals: { date: string; clicks: number; impressions: number; ctr: number; position: number }[]; current: GscRow[]; previous: GscRow[]; calls: number }>`**. Exactly 3 POSTs to `https://www.googleapis.com/webmasters/v3/sites/{encodeURIComponent(property)}/searchAnalytics/query`:
    1. dimensions `["date"]`, from `max(lastStoredDate − 3 days, today − 90 days)` (or `today − 90` if never stored) to `today − 1`;
    2. dimensions `["query","page"]`, `rowLimit: 1000`, current window `today−30 … today−3`;
    3. the same for the previous window `today−58 … today−31`.
    
    Windows are 28 days, ending 3 days ago because of the GSC data lag.
  - `saveGscData(tx, siteId, data, now)`: upserts the totals and replaces both windows.
  - `export interface GscInsights { hasData: boolean; clicks: { current: number; previous: number } | null; impressions: { current: number; previous: number } | null; lostQueries: { query: string; page: string; clicksBefore: number; clicksNow: number; positionBefore: number; positionNow: number }[]; quickWins: { query: string; page: string; position: number; impressions: number }[]; contentGaps: { query: string; impressions: number; bestPosition: number }[] }`
  - `export function analyzeGsc(current: GscRow[], previous: GscRow[], pages: ReadonlyMap<string, PageSnapshot>): GscInsights` (pure). The rules:
    - **`hasData`** = `current.length + previous.length > 0`. When it is false, every list is empty and `clicks`/`impressions` are `null`.
    - **`lostQueries`**: a query+page with ≥ 10 previous clicks and either ≥ 50% fewer clicks now or a position worse by ≥ 3. Top 20 by clicks lost.
    - **`quickWins`**: current position between 4 and 15 inclusive, with ≥ 50 impressions. Top 20 by impressions.
    - **`contentGaps`**: queries (summed over pages) with ≥ 100 impressions and best position > 15, where no page in `pages` has a title or H1 containing every query token of 3+ characters (case-insensitive). Top 20.

- [ ] **Step 1: Write failing tests.**
  - The client tests use a fake `fetchImpl` and assert:
    - exactly 3 calls;
    - the request bodies (dimensions, dates for `today = 2026-12-13`, `rowLimit`);
    - `invalid_grant` → `GscRevokedError`;
    - the access token never appears in a thrown error message.
  - The analysis tests cover each rule's thresholds at the boundary (position 4 and 15 are in, 3.9 and 15.1 are out), plus **`zero rows: hasData false and nulls, not zeros`**.
- [ ] **Step 2:** Run `pnpm vitest run tests/lib/gsc`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat(gsc): 3-call Search Console fetch and regression/quick-win/gap analysis`.

### Task 5: Search Console connect (OAuth, beta allow-list)

**Files:**
- Create:
  - `src/app/api/gsc/connect/route.ts`, `src/app/api/gsc/callback/route.ts`, `src/app/api/gsc/disconnect/route.ts`
  - `src/lib/gsc/oauth.ts`
- Modify: `.env.example`, `docs/runbook-deploy.md`
- Test: `tests/lib/gsc/oauth.test.ts`

**Interfaces:**
- Consumes: Better Auth session helpers (as used by `src/app/api/runs/[runId]/route.ts`); `encryptSecret`; `sites`, `gscConnections`.
- Produces:
  - `isGscBetaUser(email: string): boolean`: reads `HUI_GSC_BETA_EMAILS` and compares case-insensitively.
  - `buildAuthUrl({ siteId, state }): string`. It uses:
    - client `GSC_GOOGLE_CLIENT_ID` / `GSC_GOOGLE_CLIENT_SECRET`, falling back to `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`;
    - redirect `${BETTER_AUTH_URL}/api/gsc/callback`;
    - scope `webmasters.readonly`;
    - `access_type=offline` and `prompt=consent`.
  - `pickProperty(siteDomain: string, siteOrigin: string, entries: { siteUrl: string; permissionLevel: string }[]): string | null`. The order is:
    1. prefer `sc-domain:<registrable domain>`;
    2. otherwise the URL-prefix property equal to the origin with a trailing `/`;
    3. ignore `siteUnverifiedUser`;
    4. otherwise `null`.
  - **Routes:**
    - `GET /api/gsc/connect?siteId=` requires the site owner and a beta user. It sets a signed, httpOnly, 10-minute `gsc_state` cookie, then redirects.
    - `GET /api/gsc/callback` verifies the state and owner, exchanges the code, calls `GET https://www.googleapis.com/webmasters/v3/sites`, and stores the encrypted refresh token, the property (or `null`, so the site page asks the owner to pick), and `googleEmail` from the id_token or userinfo. It then redirects to `/sites/{siteId}?gsc=connected`, or to `?gsc=no_property`.
    - `POST /api/gsc/disconnect` revokes the token at `https://oauth2.googleapis.com/revoke` on a best-effort basis and deletes the row.
  - The callback and connect routes return 404 for non-owners, never 403.

- [ ] **Step 1: Write failing tests:**
  - `pickProperty` cases: domain property wins; prefix match; unverified ignored; none → null.
  - `isGscBetaUser` handles case and whitespace.
  - The state cookie round-trips, and a tampered state is rejected.
  - The refresh token is never in the redirect URL or the JSON response.
- [ ] **Step 2:** Run `pnpm vitest run tests/lib/gsc/oauth.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Add the env names to `.env.example` and to the runbook env matrix, for both Vercel and the worker. The worker needs `GSC_GOOGLE_CLIENT_ID/SECRET` for token refresh.
- [ ] **Step 4:** Run the tests, `pnpm typecheck` and `pnpm lint`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(gsc): Search Console OAuth connect for beta users`.

### Task 6: The daily run pipeline

**Files:**
- Create: `src/lib/daily/pipeline.ts`, `src/lib/daily/score.ts`, `src/lib/daily/readout-types.ts` (created in Task 1, finalized here)
- Test: `tests/lib/daily/pipeline.test.ts`, `tests/lib/daily/score.test.ts`

**Interfaces:**
- Consumes:
  - from earlier tasks: `crawlSite` + conditional options (Task 2); `diffCrawl`, `loadPageState`, `savePageState` (Task 3); `fetchGscData`, `saveGscData`, `analyzeGsc`, `refreshAccessToken`, `GscRevokedError` (Task 4);
  - existing code: `runChecks` (`src/lib/audit/checks`), `categoryScore`, `computeScore` (`src/lib/audit/score.ts`), `fetchCwv`, `cwvFindings` (`src/lib/audit/cwv.ts`), `decryptSecret`.
- Produces:
  - `export interface DailyDeps { db: Db; crawl: typeof crawlSite; fetchCwv: typeof fetchCwv; gsc: { refresh: typeof refreshAccessToken; fetch: typeof fetchGscData }; pagespeedKey: string | null; now: () => Date; claimId?: string; isFinalAttempt?: boolean }`. There is **no model field.**
  - `export function isFullCrawlDay(siteId: string, localDate: string): boolean`: true when the local date's weekday equals `parseInt(sha256(siteId).slice(0, 8), 16) % 7`, or when the site has no page state yet.
  - `export function dailyScore(args: { findings: Finding[]; measured: Set<Category>; performance: { score: number | null; measuredAt: string | null }; lastAudit: { categoryScores: Record<Category, number | null>; createdAt: string } | null }): { score: number | null; partial: boolean; categories: Record<Category, number | null>; carried: { category: Category; from: string }[] }`. The rules:
    - technical, onPage, schema and images are recomputed;
    - content and aiReadiness are carried from `lastAudit` with its date;
    - performance uses today's PSI on a full day, otherwise the carried value if `measuredAt` is ≤ 8 days old, otherwise `null`;
    - a `null` category is left out of the weighted score and makes the result `partial`.
  - `export interface DailyReadout { localDate: string; full: boolean; baseline: boolean; changes: PageChange[]; regressions: PageChange[]; checks: { newFindings: Finding[]; resolvedCodes: string[] }; gsc: GscInsights | null; gscNotMeasured: string | null; score: ReturnType<typeof dailyScore>; notMeasured: { what: string; reason: string }[]; stats: RunUsage }`
  - `export async function executeDailyRun(runId: string, deps: DailyDeps): Promise<void>`. In order:
    1. Claim the run.
    2. Load the site and its page state. An empty state means `baseline: true`, so the run is full.
    3. Crawl, with `conditional: !full`, `previous: state` and `maxPages: 100`.
    4. Diff.
    5. Run the checks, and compare the finding codes with the previous readout's to get `newFindings` and `resolvedCodes`.
    6. On a full day only, run PSI on the home page plus up to 4 pages, using the same page pick as the audit pipeline.
    7. If an active GSC connection exists: refresh, fetch, save and analyze. On `GscRevokedError`, set the connection to `status: 'revoked'` and `gscNotMeasured: "Search Console access was revoked"`. Any other GSC error sets `gscNotMeasured: "Search Console was unavailable today"` and still succeeds.
    8. Score.
    9. In one transaction: `savePageState`, insert `page_changes`, insert `daily_readouts`, set `runs.usage`, mark the run succeeded, and set `sites.lastDailySuccessAt` and `dailyFailureNotifiedAt = null`.
    
    If the crawl is blocked (`crawl.blocked`), the run **succeeds** with the readout notMeasured entry `"Crawl blocked by the site"`, no page-state changes and no removed pages.

- [ ] **Step 1: Write failing tests** (PGlite, with fake crawl/GSC/PSI deps):
  - `first run is a full baseline and writes page_state, no changes`
  - `incremental day sends conditional crawl and writes only changed rows`
  - `full day calls PSI once per page (max 5); incremental day calls it zero times`
  - `zero AI calls: DailyDeps has no model and tokensUsed stays 0`
  - `revoked GSC: run succeeds, gscNotMeasured set, connection status revoked`
  - `blocked crawl: succeeds, notMeasured says blocked, page_state untouched`
  - `score carries content and aiReadiness from latest audit with its date`
  - `performance older than 8 days becomes null and score is partial`
  - `isFullCrawlDay spreads 700 random site ids roughly evenly (each weekday 60–140)`
- [ ] **Step 2:** Run `pnpm vitest run tests/lib/daily`. Expected: FAIL.
- [ ] **Step 3:** Implement. Reuse the claim/fail helpers from `src/lib/audit/pipeline.ts`, exporting them if they are not yet exported. Do not duplicate them.
- [ ] **Step 4:** Run `pnpm vitest run tests/lib/daily tests/lib/audit`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(daily): zero-AI daily run (incremental crawl, diff, checks, GSC, score carry-over)`.

### Task 7: Hourly dispatcher and the `daily-run` task

**Files:**
- Create: `src/lib/daily/dispatch.ts`, `src/lib/daily/entitlement.ts`, `src/trigger/daily-run.ts`, `src/trigger/daily-loop-dispatch.ts`
- Test: `tests/lib/daily/dispatch.test.ts`

**Interfaces:**
- Consumes: `executeDailyRun`, `DailyDeps` (Task 6); `runs.localDate` and the unique index (Task 1).
- Produces:
  - `export async function isSiteEntitled(db: Db, siteId: string): Promise<boolean>`. For now it returns `sites.dailyEnabled`. Plan 2 replaces it with a subscription and site-limit check.
  - `export function localDateAndHour(timezone: string, now: Date): { localDate: string; hour: number }`. It uses `Intl.DateTimeFormat`. An invalid timezone falls back to UTC.
  - `export async function createDueDailyRuns(db: Db, now: Date): Promise<{ runId: string; siteId: string; localDate: string }[]>`:
    - selects entitled, enabled sites with local `hour >= dailyHour`;
    - inserts `runs` rows with `type 'daily'`, `mode 'paid'`, `tokenBudget 0`, `localDate` and `full = isFullCrawlDay(...)`, using `ON CONFLICT DO NOTHING` on the partial unique index;
    - returns only the rows actually inserted.
  - **Trigger task `daily-run`:** payload `{ runId }`, `machine: "small-1x"`, `maxDuration: 600`, queue `{ name: "daily-run", concurrencyLimit: 10 }`, the same retry policy as `audit-run`, and `onFailure` → `markRunAbandoned` + `notifyDailyOutcome` (Task 8).
  - **Scheduled task `daily-loop-dispatch`:** cron `"7 * * * *"`. It calls `createDueDailyRuns`, then `tasks.batchTrigger("daily-run", ...)` in chunks of 100, each item with `idempotencyKey` `daily:{siteId}:{localDate}` (global scope). Then it stamps `triggerRunId` and `enqueuedAt` as `enqueueAuditRun` does.

- [ ] **Step 1: Write failing tests:**
  - **`site at dailyHour 5 in America/New_York is due at 10:07Z in winter, not at 09:07Z`**
  - **`exactly one run per local date even when dispatched twice in the same hour`**
  - **`skipped ticks catch up later the same local date; next local date creates a new run`**
  - **`DST spring-forward date: still one run`** (America/New_York, 2027-03-14)
  - **`site with dailyEnabled false or not entitled is never due`**
  - **`invalid timezone falls back to UTC`**
- [ ] **Step 2:** Run `pnpm vitest run tests/lib/daily/dispatch.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement the functions and both Trigger tasks. Type-check against the SDK types in `node_modules/@trigger.dev/sdk`, not memory.
- [ ] **Step 4:** Run the tests and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(daily): hourly dispatcher with one run per site per local date`.

### Task 8: Cheap notifications (regressions and failure streaks only)

**Files:**
- Create: `src/lib/daily/notify.ts`
- Test: `tests/lib/daily/notify.test.ts`

**Interfaces:**
- Consumes: `sendEmail` (`src/lib/email/send.ts`), `dailyReadouts`, `sites`, `gscConnections`; the owner email lookup pattern from `src/lib/free-audit/notify.ts`.
- Produces: `export async function notifyDailyOutcome(db: Db, runId: string, now?: () => Date): Promise<"sent" | "skipped">`. The rules:
  - **Failed run:** email only if `sites.dailyFailureNotifiedAt` is null, then set it. This gives one email per failure streak; Task 6 resets it on success. The subject is `HUI couldn't check {domain} today`, and the body gives the fixed user-facing reason.
  - **Succeeded run with ≥ 1 regression, or a `newFindings` entry of severity `critical` or `high`:** email `{n} problems found on {domain}`, listing up to 10 items with a link to `/sites/{siteId}`.
  - **Revoked GSC:** email once, gated by `gsc_connections.revokedNotifiedAt`.
  - **Everything else:** skipped. Never send more than 1 email per site per local date; the readout id guards this.
  - Each send increments `runs.usage.emails`.

- [ ] **Step 1: Write failing tests**, one per rule. Include **`two failures in a row send one email; success then failure sends again`** and **`no regressions → skipped, no sendEmail call`**.
- [ ] **Step 2:** Run `pnpm vitest run tests/lib/daily/notify.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Call it at the end of `daily-run`'s `run` (best-effort, errors swallowed) and in `onFailure`.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat(daily): email only on regressions, new failure streaks and revoked GSC`.

### Task 9: Site page with the readout, score trend, missed-run warning and GSC controls

**Files:**
- Create:
  - `src/app/sites/[siteId]/page.tsx`
  - `src/lib/daily/view.ts`
  - `src/components/site/readout.tsx`, `src/components/site/gsc-card.tsx`
- Modify: `src/app/sites/[siteId]` loading/Suspense per `cacheComponents` (read `node_modules/next/dist/docs/` for dynamic APIs under Suspense first)
- Test: `tests/lib/daily/view.test.ts`, `tests/components/site-readout.test.tsx`

**Interfaces:**
- Consumes: `dailyReadouts`, `runs`, `sites`, `gscConnections`; `isGscBetaUser` (Task 5).
- Produces: `export async function buildSiteView(db: Db, siteId: string, accountId: string, now: Date): Promise<SiteView | null>`. It returns `null` for a non-owner, and the page then calls `notFound()`. `SiteView` contains:
  - `latestReadout`;
  - `scoreTrend: { localDate; score; partial }[]` (last 30 succeeded daily runs);
  - `missedRun: { lastSuccessAt: string | null; lastFailure: string | null } | null` (non-null when the last success is older than 48h, or there is none while `dailyEnabled`);
  - `gsc: { state: 'coming_soon' | 'connect' | 'pick_property' | 'connected' | 'revoked'; property: string | null; googleEmail: string | null }`.
- **Page content:**
  - a score card showing "Partial" and "carried from audit on {date}" labels;
  - a regressions list, quick wins, content gaps and changes, each collapsed by default;
  - "Not measured" lines with their reasons;
  - the missed-run banner;
  - the GSC card, whose button posts to `/api/gsc/connect`, or a property picker on `pick_property` that posts to a small server action saving `property`.

- [ ] **Step 1: Write failing tests:**
  - `view.test.ts`:
    - missedRun is null at 47h and set at 49h;
    - a non-owner gets null;
    - a non-beta user gets `coming_soon`;
    - `gsc.state` covers revoked and pick_property.
  - Component test: a `null` performance renders "Not measured", never "0".
- [ ] **Step 2:** Run `pnpm vitest run tests/lib/daily/view.test.ts tests/components/site-readout.test.tsx`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the tests, `pnpm typecheck`, `pnpm lint` and `pnpm build`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(site): daily readout page with score trend, missed-run warning and Search Console card`.

### Task 10: Retention, cost telemetry and the operator scripts

**Files:**
- Create:
  - `src/lib/daily/prune.ts`, `src/trigger/prune-data.ts`
  - `scripts/enable-daily.ts`, `scripts/cost-report.ts`
- Modify: `docs/runbook-deploy.md`
- Test: `tests/lib/daily/prune.test.ts`, `tests/lib/daily/cost.test.ts`

**Interfaces:**
- Produces:
  - **`export async function pruneSiteData(db: Db, now: Date): Promise<{ snapshots: number; changes: number; readouts: number }>`**. It deletes:
    - `page_snapshots` of audit runs, except each site's latest 2 audit runs (nothing reads old snapshots; only `pipeline.ts` writes them);
    - `page_changes` older than 90 days;
    - `daily_readouts` older than 90 days, except the latest per site;
    - `gsc_daily_totals` older than 480 days.
    
    It deletes in batches of 5,000 rows.
  - **Scheduled task `prune-data`:** cron `"17 3 * * *"`.
  - **`export function estimateCost(usage: RunUsage[], prices: { triggerUsdPerSec: number; dbUsdPerGbMonth: number; dbBytes: number; sites: number }): { perSiteMonthUsd: number; computeUsd: number; storageUsd: number }`** (pure).
  - **`scripts/cost-report.ts`:** reads the last 30 days of `runs.usage` and `pg_total_relation_size` for the daily tables, plus the env prices. It prints per-site cost, totals, and the share of not-modified fetches.
  - **`scripts/enable-daily.ts <domain> [--hour 5] [--tz America/New_York]`:** sets `dailyEnabled`, `timezone` and `dailyHour` on the matching site(s) and prints them. It never creates sites.

- [ ] **Step 1: Write failing tests:**
  - prune keeps the latest 2 audits' snapshots and the latest readout;
  - prune deletes old changes;
  - `estimateCost` arithmetic on fixed inputs (e.g. 30 runs × 120 s × $0.0000338/s = $0.1217 compute).
- [ ] **Step 2:** Run `pnpm vitest run tests/lib/daily/prune.test.ts tests/lib/daily/cost.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Document both scripts and the cost env vars in the runbook.
- [ ] **Step 4:** Run the tests, then the full `pnpm test`, `pnpm typecheck`, `pnpm lint` and `pnpm build`. Expected: all PASS.
- [ ] **Step 5:** Commit `feat(ops): data retention, per-run usage cost report, enable-daily script`.

### Task 11: Google OAuth setup and deploy (owner + controller)

Not a code task. The controller does it with the owner after Task 10 passes final review.

- [ ] **Step 1:** In Google Cloud project `hui-seo`, set up the OAuth consent screen:
  - External, app name HUI;
  - support email chosen by the owner;
  - homepage https://huiformula.com, privacy https://huiformula.com/privacy, terms https://huiformula.com/terms;
  - authorized domain huiformula.com;
  - scope `webmasters.readonly`;
  - test users = the owner's Google account(s) holding the Search Console properties.
  
  Enable "Google Search Console API". Create a Web OAuth client with redirect `https://huiformula.com/api/gsc/callback`. The owner pastes the client id/secret into `.env.worker.local` as `GSC_GOOGLE_CLIENT_ID` / `GSC_GOOGLE_CLIENT_SECRET`, and sets `HUI_GSC_BETA_EMAILS`.
- [ ] **Step 2:** Deploy in order: migration 0009 → worker → web, from a clean worktree, with Vercel env set from the file by piping.
- [ ] **Step 3:** Dogfood:
  - run `scripts/enable-daily.ts huiformula.com --tz America/New_York`;
  - connect GSC on `/sites/{id}`;
  - trigger one `daily-run` by hand and check the readout;
  - leave it 7 days. Success criterion from the spec: 7 consecutive days, each run succeeded or shows a visible reason.
- [ ] **Step 4:** After 7 days, run `scripts/cost-report.ts` and record the per-site cost in the ledger. Then record the GSC flow as a demo video, and submit the consent screen for Google verification (owner approves the submission).
