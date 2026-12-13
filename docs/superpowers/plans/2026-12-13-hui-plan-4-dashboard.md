# HUI Plan 4 — Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A signed-in owner lands on `/dashboard`, sees their sites, and per site gets a workspace with Overview, Rankings, Daily loop (controls, history, run now), Review queue and Articles placeholders, and Settings — with costly features gated to a beta allow-list, and beta users able to add sites.

**Architecture:** Server-rendered Next.js pages over the existing Drizzle schema. All new data access lives in small `src/lib/dashboard/*` modules that take `db` and return plain view objects (tested on PGlite); pages only render them. Mutations are server actions that re-check ownership. One new run mode, `beta`, reuses the free-audit worker path on HUI's key with the paid-size crawl. No new external API calls.

**Tech Stack:** Next.js 16.5 App Router (cacheComponents), React, Drizzle + Postgres (PGlite in tests), Trigger.dev v4.9.7, vitest, pnpm, Node 22.

**Spec:** `docs/superpowers/specs/2026-12-13-hui-dashboard-queue-connectors-design.md` (§1, §2, §9 phase 1, "Who sees what"), which extends `docs/superpowers/specs/2026-12-11-mvp-design.md`. Read both.

## Global Constraints

- Read `node_modules/next/dist/docs/` guides before writing pages, layouts, server actions, `notFound`, dynamic params and Suspense (AGENTS.md). Session and DB reads go inside `<Suspense>`; no `"use cache"` on anything user-specific.
- Owner-only: every page and action under `/sites/[siteId]` and `/dashboard` resolves the session user and the site's `account_id`; a non-owner or missing site gets `notFound()` (never 403, never data).
- **Beta gate:** `HUI_BETA_EMAILS` — comma-separated, trimmed, case-insensitive, exactly like `isGscBetaUser` in `src/lib/gsc/oauth.ts`. Beta-only: daily checks, Rankings, Run now, Add a site (beta path), Review queue, Articles. Non-beta signed-in users still see `/dashboard`, their sites, Overview and audit reports.
- Locked tab copy (exact): `This is part of the HUI beta. Ask hello@postearthholdings.com to join.`
- Data honesty: unmeasured values render "Not measured" (with a reason where one exists), never 0. Search positions are labelled "average position". A query absent from the current window is "not in top 1,000", never 0.
- No new paid API calls. Rankings read only `gsc_windows` / `gsc_daily_totals`.
- Beta add-site audit: HUI's key (free-tier config), **100 pages**, sample size 8, platform daily spend cap applies, **max 10 sites per beta account**, no one-free-audit-per-account limit, no free-audit claim row.
- Run now: at most one daily run per site per local date (the existing `runs_daily_site_date_uq` index is the guarantee).
- Secrets never reach client components or logs (log `err.name` only).
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A non-owner (or signed-out user) requests any `/sites/[id]/*` tab or posts any action for another account's site → 404 / no change. (Task 3, Task 5, Task 6 tests)
2. A non-beta owner whose site has `daily_enabled = true` (set before this plan) → the dispatcher creates no daily run for it (cost guard). (Task 1 test)
3. Run now pressed twice, or pressed after today's scheduled run already exists → exactly one daily run for that local date, second press reports it already ran. (Task 5 test)
4. Invalid timezone or hour posted to the loop settings action → rejected, nothing saved. (Task 5 test)
5. Beta user adds an 11th site, or adds a domain they already have → refused with clear copy; no run created. (Task 6 test)

---

### Task 1: Beta gate and entitlement

**Files:**
- Create: `src/lib/beta.ts`
- Modify: `src/lib/daily/entitlement.ts`
- Test: `tests/lib/beta.test.ts`, `tests/lib/daily/entitlement.test.ts`

**Interfaces:**
- Produces: `isBetaUser(email: string): boolean` (reads `HUI_BETA_EMAILS`); `isAccountBeta(db: Db, accountId: string): Promise<boolean>` (looks up the account's email in the Better Auth `user` table); `isSiteEntitled(db, siteId)` now returns `dailyEnabled && isAccountBeta(owner)`.

- [ ] **Step 1: Write failing tests**
  - `isBetaUser`: `" A@x.com "` matches list `"a@x.com, b@y.com"`; empty email false; unset env false; partial match `a@x.co` false.
  - `isSiteEntitled`: (a) daily enabled + beta owner → true; (b) daily enabled + non-beta owner → false; (c) daily disabled + beta owner → false; (d) unknown site → false.
  - Dispatcher integration: with a non-beta owner and `daily_enabled = true`, `createDueDailyRuns` (existing, `src/lib/daily/dispatch.ts`) returns no run for that site.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/beta.test.ts tests/lib/daily/entitlement.test.ts` — expect FAIL.
- [ ] **Step 3: Implement.** `isGscBetaUser` keeps its own env var; do not merge the lists.
- [ ] **Step 4: Run** the two files plus `tests/lib/daily/dispatch.test.ts` — expect PASS (update dispatch fixtures to set `HUI_BETA_EMAILS` for the owner where they expect runs).
- [ ] **Step 5: Document** `HUI_BETA_EMAILS` in `.env.example` and `docs/runbook-deploy.md` (Vercel and worker; add it to `WORKER_ENV` in `trigger.config.ts` because the dispatcher reads it). Commit.

### Task 2: Sites list data

**Files:**
- Create: `src/lib/dashboard/sites.ts`
- Test: `tests/lib/dashboard/sites.test.ts`

**Interfaces:**
- Consumes: `isBetaUser`; schema `sites`, `runs`, `audit_reports`, `daily_readouts`, `gsc_connections`; `DailyReadout` from `src/lib/daily/readout-types.ts`.
- Produces:
```ts
export interface SiteCard {
  siteId: string; domain: string;
  score: { value: number | null; partial: boolean; source: "daily" | "audit"; at: string } | null; // null = never scored
  scoreReason: string | null;          // e.g. reachability reason when the latest daily score is null
  daily: { enabled: boolean; lastRunStatus: "succeeded" | "failed" | "running" | "queued" | null; lastRunAt: string | null; missed: boolean };
  gscConnected: boolean;               // gsc_connections.status = 'active' with a property
  latestAuditRunId: string | null;     // link target for "View report"
}
export function listSiteCards(db: Db, accountId: string, now: Date): Promise<SiteCard[]>;
```
- Score: latest succeeded daily readout's `score.score` if a daily readout exists, else latest succeeded audit report's `score`. `missed` uses the same 48 h rule as `buildSiteView` (R19: only while daily enabled) — reuse, do not copy, by extracting the rule from `src/lib/daily/view.ts` into an exported `isMissedRun(...)`.
- Sites with the same domain for one account: list each row (do not merge); order by domain then created.

- [ ] **Step 1: Write failing tests:** owner sees only their sites; daily score preferred over audit score; null daily score → `value: null` with `scoreReason` set; never-audited site → `score: null`; missed flag true only when enabled and last success > 48 h; GSC connected only for active+property.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/dashboard/sites.test.ts` — FAIL.
- [ ] **Step 3: Implement** with at most one query per table (no per-site N+1 loops; use `inArray` over the account's site ids).
- [ ] **Step 4: Run** — PASS; also `tests/lib/daily/view.test.ts` still passes after the extraction.
- [ ] **Step 5: Commit.**

### Task 3: `/dashboard` page, sign-in landing, header link

**Files:**
- Create: `src/app/dashboard/page.tsx`, `src/components/dashboard/site-card.tsx`, `src/components/dashboard-link.tsx`
- Modify: `src/components/auth-form.tsx` (default destination), `src/components/header-nav.tsx` (render `DashboardLink`), sign-up verification callback so a plain sign-up (no `url`) lands on `/dashboard`
- Test: `tests/app/dashboard.test.tsx`, `tests/components/site-card.test.tsx`

**Interfaces:**
- Consumes: `listSiteCards`, `isBetaUser`, `getSessionUser`.
- `DashboardLink` is a small server-rendered link shown only to signed-in users (session read under Suspense); header-nav stays a client component — pass the link in as a child/slot rather than reading the session in the client.

- [ ] **Step 1: Write failing tests:** signed-out → redirect to `/sign-in?next=/dashboard`; signed-in with no sites → empty state with "Audit your first site" (non-beta: links to the free-audit form; beta: the Add-a-site form from Task 6 — render a placeholder slot now, Task 6 fills it); cards render domain, score ("No score today" + reason when null, "Not scored yet" when never), daily status, missed-run warning, "Search Console connected"/"not connected", link to `/sites/{id}`; `auth-form` default destination is `/dashboard` while `?url=` still goes to `/start?url=…` and a safe `next` still wins.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** in the site's existing visual style (`globals.css`, `components/ui`); no new UI libraries.
- [ ] **Step 4: Run** tests, `pnpm typecheck`, `pnpm lint`, `pnpm build` — PASS; `/dashboard` builds as partial prerender.
- [ ] **Step 5: Commit.**

### Task 4: Site workspace with tabs

**Files:**
- Create: `src/app/sites/[siteId]/layout.tsx`, `src/components/site/site-tabs.tsx`, `src/app/sites/[siteId]/{rankings,loop,queue,articles,settings}/page.tsx` (rankings and loop render placeholders here; Tasks 5 and 7 fill them), `src/lib/dashboard/owned-site.ts`
- Modify: `src/app/sites/[siteId]/page.tsx` (becomes Overview: readout, trend, GSC headline; the GSC card moves to Settings)
- Test: `tests/app/site-workspace.test.tsx`, `tests/lib/dashboard/owned-site.test.ts`

**Interfaces:**
- Produces: `getOwnedSite(db: Db, siteId: string, accountId: string): Promise<{ id: string; domain: string; url: string; timezone: string; dailyHour: number; dailyEnabled: boolean } | null>` (strict UUID check first; null for non-owner) — used by every tab and action from here on.
- Tabs (exact labels, in order): `Overview`, `Rankings`, `Daily loop`, `Review queue`, `Articles`, `Settings`. Active tab marked `aria-current="page"`.
- Review queue and Articles pages: beta → `Coming next: HUI will propose fixes here for you to approve.` / `Coming next: article topics and drafts will appear here.`; non-beta → the locked copy.
- Settings: the existing GSC card (with its flash handling and property picker) plus the site URL; Search Console stays gated by `isGscBetaUser`.

- [ ] **Step 1: Write failing tests:** non-owner and malformed id → `notFound` on every tab; tab bar renders six tabs with the right hrefs and active state; Overview still renders the readout (existing `site-readout` tests keep passing); Settings renders the GSC card; locked copy for non-beta on Rankings/Daily loop/Review queue/Articles.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** The GSC callback and `selectGscProperty` currently redirect to `/sites/{id}?gsc=…`; change them to `/sites/{id}/settings?gsc=…` and update their tests.
- [ ] **Step 4: Run** site, gsc and dashboard tests, typecheck, lint, build — PASS.
- [ ] **Step 5: Commit.**

### Task 5: Daily loop tab — controls, history, run now

**Files:**
- Create: `src/lib/dashboard/loop.ts`, `src/app/sites/[siteId]/loop/actions.ts`, `src/components/site/loop-settings-form.tsx`
- Modify: `src/app/sites/[siteId]/loop/page.tsx`, `src/trigger/daily-loop-dispatch.ts` only if a shared "trigger one daily run" helper is extracted (reuse, do not duplicate, the idempotency key `daily:{siteId}:{localDate}`)
- Test: `tests/lib/dashboard/loop.test.ts`, `tests/app/loop-actions.test.ts`

**Interfaces:**
- Consumes: `getOwnedSite`, `isAccountBeta`, `localDateAndHour` and `validTimeZone` (existing), `createDueDailyRuns` internals.
- Produces:
```ts
export interface LoopView {
  enabled: boolean; timezone: string; dailyHour: number;
  nextRunAt: string | null;            // ISO; null when disabled
  todayRun: { status: RunStatus; runId: string } | null;
  history: { runId: string; localDate: string; status: RunStatus; full: boolean | null; durationMs: number | null; emails: number | null; finishedAt: string | null }[]; // newest first, last 30
}
export function buildLoopView(db: Db, siteId: string, now: Date): Promise<LoopView>;
export function nextDailyRunAt(timezone: string, dailyHour: number, now: Date, todayRunExists: boolean): Date; // first ":07 past dailyHour" local tick not yet used
export function createRunNow(db: Db, siteId: string, now: Date): Promise<{ kind: "created"; runId: string; localDate: string } | { kind: "exists"; status: RunStatus }>;
```
- Server actions: `saveLoopSettings(siteId, { enabled, timezone, dailyHour })` (validate tz with `validTimeZone`, hour integer 0–23; reject → `?loop=invalid`, nothing saved) and `runDailyNow(siteId)` (beta + owner; `createRunNow` then trigger the `daily-run` task with the same idempotency key the dispatcher uses; on trigger failure leave the run queued with `enqueued_at` NULL — the dispatcher's R16 pickup retries it).
- History `emails`/`durationMs` from `runs.usage`; null usage → "Not measured".
- Copy: exists → `Today's check has already run.` (or `…is running.` while queued/running).

- [ ] **Step 1: Write failing tests:** `nextDailyRunAt` across a DST change (America/New_York, 2027-03-14) and after today's run; history order and null usage; save with invalid tz/hour rejected and unchanged; non-owner/non-beta action → notFound/locked, no change; run now twice → one run, second returns `exists`; run now after the scheduled run exists → `exists`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** the page: settings form (on/off, hour select 0–23 shown as local times, timezone select prefilled with the browser zone on first enable), next run, Run now button, history table with links to Overview.
- [ ] **Step 4: Run** tests, typecheck, lint, build — PASS.
- [ ] **Step 5: Commit.**

### Task 6: Add a site (beta) — `beta` run mode

**Files:**
- Create: `src/lib/dashboard/add-site.ts`, `src/app/dashboard/actions.ts`, `src/components/dashboard/add-site-form.tsx`
- Modify: `src/lib/db/schema.ts` (`RunMode` adds `"beta"`; text column, no migration), `src/trigger/audit.ts` (accept `free` and `beta`; both on `getFreeTierConfig()`), `src/lib/audit/pipeline.ts` (`beta` uses `maxPages: 100`, `sampleSize: 8`), `src/lib/free-audit/release.ts` (release queued `free` **and** `beta` runs), `src/lib/free-audit/notify.ts` (beta runs get the same "audit ready" email), `src/app/dashboard/page.tsx` (fill the Task 3 slot)
- Test: `tests/lib/dashboard/add-site.test.ts`, extend `tests/lib/audit/pipeline.test.ts`, `tests/lib/free-audit/claim-release.test.ts`

**Interfaces:**
- Produces:
```ts
export const BETA_MAX_SITES = 10;
export const BETA_TOKEN_BUDGET: number; // Math.round(estimateAuditTokens(8) * 1.5)
export type AddSiteDecision =
  | { kind: "started"; siteId: string; runId: string }
  | { kind: "queued"; siteId: string; runId: string }
  | { kind: "denied"; reason: "not_beta" | "email_unverified" | "invalid_url" | "site_limit" | "already_added"; siteId?: string };
export function addBetaSite(args: { db: Db; user: { id: string; email: string; emailVerified: boolean }; rawUrl: string; now: Date; dailyTokenCap: number; enqueue: (runId: string) => Promise<void> }): Promise<AddSiteDecision>;
```
- Mirrors `requestFreeAudit` (`src/lib/free-audit/gate.ts`): `normalizeInputUrl`, one transaction creating `sites` + `runs` (`type 'audit'`, `mode 'beta'`, `tokenBudget BETA_TOKEN_BUDGET`), `reserveSpend` against the platform daily cap, enqueue after commit, give the budget back on enqueue failure. No `free_audit_claims` row. `already_added` when the account already has a site with that domain (return its `siteId`). `site_limit` when the account owns `BETA_MAX_SITES` sites. Reaper still covers beta runs (they reserve spend).
- Action redirects: started/queued → `/audits/{runId}` (existing live progress page); denied → `/dashboard?add=<reason>` with copy: not_beta `Adding sites is part of the HUI beta.`, invalid_url `That doesn't look like a website address.`, site_limit `Beta accounts can have up to 10 sites.`, already_added links to the existing site.

- [ ] **Step 1: Write failing tests:** started with spend reserved; queued when the cap is hit (and the hourly release picks up `beta`); 11th site → `site_limit`, no rows; same domain → `already_added` with existing id; non-beta → `not_beta`; pipeline uses 100 pages and sample 8 for `beta`; worker no longer aborts `beta` with "BYOK not yet supported" (still aborts `paid`).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** add-site, audit, free-audit, dashboard tests, typecheck, lint, build — PASS.
- [ ] **Step 5: Commit.**

### Task 7: Rankings tab

**Files:**
- Create: `src/lib/dashboard/rankings.ts`, `src/components/site/rankings-table.tsx`
- Modify: `src/app/sites/[siteId]/rankings/page.tsx`
- Test: `tests/lib/dashboard/rankings.test.ts`, `tests/components/rankings-table.test.tsx`

**Interfaces:**
- Consumes: `gsc_windows` (`GscRow { query, page, clicks, impressions, ctr, position }`, windows `current` / `previous`, max 1,000 rows each), `gsc_connections`.
- Produces:
```ts
export type PositionBand = "1-3" | "4-10" | "11-20" | "21+";
export interface RankingRow {
  query: string; page: string; clicks: number; impressions: number; ctr: number; position: number;
  band: PositionBand;
  previous: { position: number; clicks: number } | "not_in_top_1000" | "no_previous_window";
  opportunity: boolean;                // band 4-10 or 11-20 AND impressions >= OPPORTUNITY_MIN_IMPRESSIONS
}
export const OPPORTUNITY_MIN_IMPRESSIONS = 100;
export interface RankingsView {
  state: "not_connected" | "no_data_yet" | "ok";
  window: { start: string; end: string } | null;
  truncated: boolean;                  // current window returned 1,000 rows
  rows: RankingRow[];                  // sorted by clicks desc, then impressions desc
}
export function buildRankings(db: Db, siteId: string): Promise<RankingsView>;
```
- Rows aggregate per query (a query on several pages → the row for its page with most clicks; `page` is that page). Previous matched by query. When the previous window row list was truncated and the query is absent, `previous` is `not_in_top_1000`; when there is no previous window, `no_previous_window`.
- UI: filters (All, 1–3, 4–10, 11–20, 21+, Opportunities), text search, column "Avg. position", change arrows; empty states: not connected → link to Settings with what connecting adds; no data yet → "Search Console data appears after the next daily check."; truncated → "Showing Google's top 1,000 queries."
- "Write about this" is not built here (Articles is a later plan).

- [ ] **Step 1: Write failing tests:** band boundaries (3.0 → 1-3, 3.01 → 4-10, 10.5 → 11-20, 20.01 → 21+); opportunity threshold; per-query aggregation; previous states; not connected / no data states; sort order; table renders "Not measured"/labels per constraints and filters rows client-side.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** tests, typecheck, lint, build — PASS.
- [ ] **Step 5: Commit.**

### Task 8: Move-site operator script

**Files:**
- Create: `scripts/move-site.ts`, `src/lib/dashboard/move-site-args.ts`
- Modify: `package.json` (`"move-site": "tsx scripts/move-site.ts"`), `docs/runbook-deploy.md`
- Test: `tests/lib/dashboard/move-site-args.test.ts`, `tests/lib/dashboard/move-site.test.ts`

**Interfaces:**
- Usage (exact): `move-site --site-id <uuid> --to-account <email> [--dry-run]`.
- Produces: `parseMoveSiteArgs(argv: string[])` (pure) and `moveSite(db: Db, siteId: string, toEmail: string): Promise<{ moved: boolean; from: string; to: string }>` — updates `sites.account_id` and `gsc_connections.account_id` in one transaction; refuses an unknown site or account; prints site id, domain, from-account email and to-account email; `--dry-run` prints without writing.

- [ ] **Step 1: Write failing tests:** arg validation (UUID, email, unknown flag); move updates both tables atomically; unknown site/account refused with non-zero exit path.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS. **Step 5: Commit.**

### Task 9: Deploy and dogfood (controller + Edmond)

- [ ] Run the full suite, typecheck, lint, build on the branch.
- [ ] Edmond sets `HUI_BETA_EMAILS` (his account email) in `.env.worker.local`; controller pipes it to Vercel production. No migration in this plan.
- [ ] Merge to main and push **only with Edmond's approval**; pushing main deploys the web on Vercel. Deploy the worker from a clean worktree first (beta run mode + entitlement change), then the web.
- [ ] Edmond signs in → lands on `/dashboard`; adds huiformula.com and coffeeinformer.com via Add a site; Snack Plushies' existing site row is checked and moved with `move-site` if it belongs to another account.
- [ ] Turn on daily checks from the Daily loop tab for each; press Run now once; confirm one run per site in Trigger and the history row.
- [ ] Connect Search Console from Settings for huiformula.com; after the next daily check, Rankings shows queries.
