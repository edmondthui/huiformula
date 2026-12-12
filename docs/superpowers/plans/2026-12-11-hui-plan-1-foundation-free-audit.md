# HUI Plan 1: Foundation + Free Audit Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A visitor enters any website URL, signs up with a verified email, and receives a real HUI audit report. The report has a 0–100 score (or "partial"), category sections and a prioritized action plan. It runs on HUI's own cheap model, under the free-audit limits.

**Architecture:** A Next.js App Router app on Vercel with Postgres through Drizzle. The audit is a deterministic pipeline (`executeAudit`) with every external dependency injected, wrapped by a Trigger.dev task. Our code does the crawling and checks. AI is only called through `runAiStep`, which enforces a token budget before each call and accepts only structured (zod) output. The provider layer is multi-provider from day one, so Plan 2's bring-your-own-key slots straight in.

**Tech Stack:** TypeScript (strict), Next.js App Router, pnpm, Drizzle ORM + Postgres (Neon in prod, PGlite in tests), Better Auth, Resend, Trigger.dev v4, Vercel AI SDK (`ai`, `@ai-sdk/anthropic`, `@ai-sdk/google`, `@ai-sdk/openai`, `@ai-sdk/openai-compatible`), zod, cheerio, robots-parser, tldts, Tailwind + shadcn/ui, Vitest + Testing Library. Install the latest stable versions and pin them in the lockfile. Where an API name below differs in the installed version, follow the installed version's docs and keep our interfaces unchanged.

**Spec:** `docs/superpowers/specs/2026-12-11-mvp-design.md`

**Plan series:** 1 Foundation + free audit (this plan) · 2 Billing, BYOK keys, site connection (WordPress + companion plugin), approval queue, apply/rollback, manual mode · 3 Daily loop, GSC, weekly audits, missed-run warnings · 4 Articles + topic suggestions · 5 Onboarding polish, dashboard, launch.

## Global Constraints

- Product name in all UI copy: **HUI**. Never "SEO God". Domain: `huiformula.com`.
- Keep the MIT notices of AgriciDaniel/claude-seo and AKCodez/seo-god in `THIRD_PARTY_NOTICES.md`.
- **No Google SERP scraping** anywhere.
- **Data honesty:** a metric that was not measured is `null` in data and shown as "Not measured" in the UI. It is never `0`, never extrapolated. A score computed from fewer than all categories is flagged `partial: true`.
- **Spend:** every AI call goes through `runAiStep`. Its budget is checked *before* the call. Free audits also count against the platform's global daily token cap.
- **Secrets** (API keys, tokens) are never logged, never returned to the client, never put in error messages. The UI shows only the last 4 characters.
- **Crawl defaults:** 3 redirect hops, 30s timeout per page, concurrency 5, 1s delay per host, respect robots.txt, sitemap first then internal links. Page cap: **100** for paid audits, **25** for free audits.
- **Score weights:** technical 22, content 23, onPage 20, schema 10, performance 10, aiReadiness 10, images 5.
- **Free audit:** email-verified account; 1 free audit per registrable domain; 1 per account; 3 per IP per 24h; global daily platform token cap from env `HUI_FREE_DAILY_TOKEN_CAP`. Requests over the cap are `queued`, not rejected.
- End every commit message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Bot-protected sites** (Cloudflare challenge, 403 or 429 on every page) must produce a report that says "crawl blocked", with technical and other categories `null`. They must never produce a near-perfect score from zero pages. *Test in Task 11.*
2. **JS-rendered sites** (an SPA shell where nearly every page has fewer than 50 words) must yield one `JS_RENDERED_CONTENT` finding, not a `THIN_CONTENT` finding on every page. *Test in Task 8.*
3. **URL input variants** (`example.com`, `http://www.example.com/blog?x=1`, `HTTPS://Example.COM/`) must normalize to the same registrable domain for free-audit claims, and to a sensible crawl start URL. *Tests in Tasks 6 and 12.*
4. **Malformed structured output from cheap models** (invalid JSON, or a schema mismatch twice in a row) must mark the step `failed` and the dependent category `null`. It must never invent a score. *Test in Task 5.*
5. **Huge or non-HTML responses** (a 20 MB page, a PDF linked internally, a page with no `<html>`) must be skipped or truncated at 5 MB without crashing the crawl. *Test in Task 7.*

---

### Task 1: Scaffold the app, repo and tooling

**Files:**
- Create: the Next.js app at repo root (`create-next-app` with TypeScript, App Router, Tailwind, `src/` dir, ESLint), `vitest.config.ts`, `.env.example`, `THIRD_PARTY_NOTICES.md`, `tests/smoke.test.ts`, `.gitignore` additions (`.env*.local`, `.trigger/`).
- Keep: `GOAL.md`, `docs/`.

**Interfaces:**
- Produces: `pnpm test` (Vitest), `pnpm typecheck` (`tsc --noEmit`), `pnpm lint`. The path alias `@/*` → `src/*`.

- [ ] **Step 1:** Run `git init` in `/Users/edmondhui/Code/seo-god`. Scaffold Next.js into the existing folder, keeping `GOAL.md` and `docs/`. Add the shadcn/ui init.
- [ ] **Step 2:** Add Vitest (`environment: 'node'` by default, with `jsdom` for `*.test.tsx`), the `@/` alias, and the scripts `test`, `typecheck` and `lint`.
- [ ] **Step 3:** Write `tests/smoke.test.ts` asserting `1 + 1 === 2`. Run `pnpm test`. Expected: 1 passed.
- [ ] **Step 4:** Write `THIRD_PARTY_NOTICES.md` with the full MIT text and copyright lines for "AgriciDaniel" (claude-seo, used for the audit methodology and score weights) and "Aria Kesh" (seo-god, used for the daily-loop methodology). Copy the copyright lines from `~/.claude/plugins/cache/agricidaniel-claude-seo/claude-seo/2.0.0/skills/seo-audit/LICENSE.txt` and `~/.claude/skills/seo-god/LICENSE`.
- [ ] **Step 5:** Write `.env.example` with `DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `RESEND_API_KEY`, `EMAIL_FROM`, `HUI_MASTER_KEY` (base64, 32 bytes), `HUI_FREE_PROVIDER`, `HUI_FREE_MODEL`, `HUI_FREE_API_KEY`, `HUI_FREE_BASE_URL` (optional), `HUI_FREE_DAILY_TOKEN_CAP`, `PAGESPEED_API_KEY`, `TRIGGER_SECRET_KEY`. Leave all values empty.
- [ ] **Step 6:** Run `pnpm typecheck && pnpm lint && pnpm test`. Expected: all pass. Commit with `chore: scaffold HUI app`.

---

### Task 2: Database schema and client

**Files:**
- Create: `src/lib/db/schema.ts`, `src/lib/db/client.ts`, `drizzle.config.ts`, `tests/helpers/db.ts`, `tests/lib/db/schema.test.ts`, the generated `drizzle/` migrations.

**Interfaces:**
- Produces:
  - `db` (Drizzle Postgres client) and `type Db` (the shared Drizzle database type that the Neon and PGlite clients both satisfy) from `@/lib/db/client`.
  - `createTestDb(): Promise<Db>` from `tests/helpers/db.ts` (PGlite + migrations).
  - Tables (camelCase TS names, snake_case SQL):
    - `sites { id uuid pk, accountId text, url text, domain text, createdAt }`;
    - `runs { id uuid pk, siteId, type: 'audit', mode: 'free'|'paid', status: 'queued'|'running'|'succeeded'|'failed', tokenBudget int, tokensUsed int default 0, error text null, startedAt, finishedAt }`;
    - `runSteps { id, runId, name text, status: 'ok'|'failed'|'skipped_budget', inputTokens int, outputTokens int, error text null, createdAt }`;
    - `pageSnapshots { id, runId, url, data jsonb (PageSnapshot) }`;
    - `findings { id, runId, code, category, severity, url null, message, evidence jsonb }`;
    - `auditReports { id, runId unique, score int null, partial bool, categoryScores jsonb, businessType text null, actionPlan jsonb, notMeasured jsonb, createdAt }`;
    - `freeAuditClaims { id, userId, domain unique, ip text, runId, createdAt }`;
    - `platformSpendDaily { day date pk, tokens int }`.
  - Better Auth's tables are generated in Task 12 and added to this schema file there.

- [ ] **Step 1:** Write the test `tests/lib/db/schema.test.ts > inserts a site and an audit run`. It uses `createTestDb()`, inserts a site and a run with `tokenBudget: 1000`, reads it back, and expects `status === 'queued'` and `tokensUsed === 0`.
- [ ] **Step 2:** Run `pnpm test tests/lib/db`. Expected: FAIL (module not found).
- [ ] **Step 3:** Implement the schema, the client (Neon serverless driver), `drizzle.config.ts`, and `createTestDb` (PGlite + `migrate`). Run `pnpm drizzle-kit generate`.
- [ ] **Step 4:** Run `pnpm test tests/lib/db`. Expected: PASS. Commit with `feat(db): core audit schema`.

---

### Task 3: Secret encryption

**Files:**
- Create: `src/lib/crypto/secrets.ts`, `tests/lib/crypto/secrets.test.ts`

**Interfaces:**
- Produces: `encryptSecret(plain: string, key?: Buffer): string` (format `v1.<iv b64>.<tag b64>.<ciphertext b64>`), `decryptSecret(blob: string, key?: Buffer): string`, `maskSecret(plain: string): string` (`"••••" + last 4`; returns `"••••"` when shorter than 8). By default the key comes from `HUI_MASTER_KEY`.

- [ ] **Step 1:** Write the tests:
  - `round-trips`;
  - `two encryptions of the same plaintext differ` (random IV);
  - `tampered ciphertext throws`;
  - `wrong key throws`;
  - `maskSecret("sk-ant-abcdef1234") === "••••1234"`;
  - `maskSecret("short") === "••••"`;
  - `error message never contains the plaintext`: catch the decrypt error on a tampered blob made from `"sk-secret-XYZ"` and assert that `String(err)` does not include `"sk-secret-XYZ"`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement with `node:crypto` AES-256-GCM and a 12-byte IV.
- [ ] **Step 4:** Run them. Expected: PASS. Commit with `feat(crypto): AES-GCM secret storage`.

---

### Task 4: Multi-provider AI layer

**Files:**
- Create: `src/lib/ai/providers.ts`, `src/lib/ai/tested-models.ts`, `tests/lib/ai/providers.test.ts`

**Interfaces:**
- Produces:
  - `type ProviderId = 'anthropic' | 'google' | 'openai' | 'openai_compatible'`
  - `interface ProviderConfig { provider: ProviderId; apiKey: string; model: string; baseUrl?: string }`. `baseUrl` is required when `provider === 'openai_compatible'`.
  - `getModel(cfg: ProviderConfig): LanguageModel` (an AI SDK model instance).
  - `validateCredential(cfg: ProviderConfig, generate?: typeof generateText): Promise<{ ok: true } | { ok: false; error: string }>`. It makes a 1-token test call. The error string is sanitized: it never contains `apiKey`.
  - `getFreeTierConfig(env = process.env): ProviderConfig`. It reads the `HUI_FREE_*` variables and throws a clear error naming the missing variable (never its value).
  - `TESTED_MODELS: ReadonlyArray<{ provider: ProviderId; model: string; label: string }>`. Start it empty-but-typed. Plan 2 fills it after prompt testing.
  - `isTestedModel(provider, model): boolean`.

- [ ] **Step 1:** Write the tests:
  - `getModel returns a model for each provider` (assert `modelId` equals `cfg.model`);
  - `openai_compatible without baseUrl throws`;
  - `validateCredential returns ok:false with sanitized error`: inject a `generate` that throws `new Error("401 invalid key sk-abc123")` and assert the error has no `"sk-abc123"`;
  - `getFreeTierConfig names the missing env var`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement with `createAnthropic`, `createGoogleGenerativeAI`, `createOpenAI` and `createOpenAICompatible`, each given `{ apiKey, baseURL }`. Sanitize errors by replacing every occurrence of `cfg.apiKey` and any `sk-[\w-]+` / `AIza[\w-]+` pattern with `[redacted]`.
- [ ] **Step 4:** Run them. Expected: PASS. Commit with `feat(ai): multi-provider model factory`.

---

### Task 5: Budgeted structured AI step

**Files:**
- Create: `src/lib/ai/budget.ts`, `src/lib/ai/run-ai-step.ts`, `tests/lib/ai/run-ai-step.test.ts`

**Interfaces:**
- Consumes: `getModel`, `ProviderConfig` (Task 4); `runSteps` and `runs` (Task 2).
- Produces:
  - `class TokenBudget { constructor(limit: number, used?: number); get remaining(): number; canSpend(estimate: number): boolean; record(tokens: number): void }`
  - `type StepResult<T> = { status: 'ok'; value: T } | { status: 'failed'; reason: string } | { status: 'skipped_budget' }`
  - `runAiStep<T>(args: { name: string; runId: string; budget: TokenBudget; model: LanguageModel; schema: z.ZodType<T>; system: string; prompt: string; estimateTokens: number; recorder: StepRecorder; generate?: typeof generateObject }): Promise<StepResult<T>>`
  - `interface StepRecorder { record(step: { runId: string; name: string; status: StepResult<unknown>['status']; inputTokens: number; outputTokens: number; error?: string }): Promise<void> }`
  - `dbStepRecorder(db: Db): StepRecorder`. It inserts into `runSteps` and increments `runs.tokensUsed`.

**Behavior:**
1. If `!budget.canSpend(estimateTokens)`, record `skipped_budget` and do not call `generate`.
2. Otherwise call `generate`. On a schema or parse failure, retry **once**. If the second attempt fails, the status is `failed`. Tokens from **every** attempt are recorded and counted against the budget.
3. Provider errors (401, 429, 5xx) are `failed` with a sanitized reason and no retry. (Retrying for 429 is the Trigger.dev task's job in Task 11.)

- [ ] **Step 1:** Write the tests, using a fake `generate`:
  - `skips without calling when budget insufficient`: budget 100, estimate 500; assert `generate` was not called and the status is `skipped_budget`.
  - `returns ok and records usage`.
  - `retries once on schema failure then succeeds`.
  - `fails after two malformed outputs and never fabricates`: assert the result is exactly `{status:'failed', reason: expect.any(String)}` and there is no `value` key. (Review Focus 4.)
  - `counts tokens from failed attempts`.
  - `provider 401 is failed without retry`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Detect a schema failure with the AI SDK's `NoObjectGeneratedError.isInstance(err)` (or the installed equivalent). Read `err.usage` when present.
- [ ] **Step 4:** Run them. Expected: PASS. Commit with `feat(ai): budget-capped structured step runner`.

---

### Task 6: URL normalization and page extraction

**Files:**
- Create: `src/lib/crawl/url.ts`, `src/lib/crawl/extract.ts`, `src/lib/crawl/types.ts`, `tests/lib/crawl/url.test.ts`, `tests/lib/crawl/extract.test.ts`, `tests/fixtures/pages/*.html`

**Interfaces:**
- Produces:
  - `normalizeInputUrl(input: string): { startUrl: string; origin: string; domain: string }`. It adds `https://` when no scheme is given, lowercases the host, strips the hash, and keeps the path. `domain` is the registrable domain from `tldts.getDomain`. It throws `InvalidUrlError` for IPs, `localhost`, private ranges and non-http(s) schemes.
  - `canonicalizeLink(href: string, base: string): string | null`. It resolves the link, strips the hash, and returns null for `mailto:`, `tel:`, `javascript:` and non-http.
  - `isSameSite(url: string, origin: string): boolean`. The same host, with `www.` and the apex treated as the same.
  - `PageSnapshot { url; status: number; redirectChain: string[]; contentType: string | null; title: string | null; metaDescription: string | null; canonical: string | null; robotsMeta: string | null; xRobotsTag: string | null; h1: string[]; h2: string[]; h3: string[]; wordCount: number; internalLinks: string[]; externalLinks: string[]; images: { src: string; alt: string | null }[]; jsonLd: { raw: string; parsed: unknown | null; error: string | null }[]; hreflang: { lang: string; href: string }[]; lang: string | null; contentHash: string; isHttps: boolean; mixedContent: string[]; truncated: boolean }`
  - `extractPage(input: { url: string; status: number; redirectChain: string[]; contentType: string | null; xRobotsTag: string | null; html: string; truncated: boolean }, origin: string): PageSnapshot`. It counts words in `<body>` text, excluding `script`, `style`, `nav`, `footer` and `noscript`. `contentHash` is the sha256 of the normalized body text.

- [ ] **Step 1:** Write the URL tests:
  - `example.com`, `http://www.example.com/blog?x=1` and `HTTPS://Example.COM/` all give `domain === 'example.com'` (Review Focus 3);
  - `blog.example.co.uk` gives `domain === 'example.co.uk'`;
  - `localhost`, `http://192.168.1.1` and `ftp://x.com` throw;
  - `www.example.com` and `example.com` are the same site;
  - `mailto:` returns null.
- [ ] **Step 2:** Write the extraction tests against the fixtures `full.html`, `empty-shell.html` and `broken-jsonld.html`:
  - title, meta, canonical, H1s, image alts and hreflang are extracted;
  - links are split into internal and external;
  - invalid JSON-LD gives `parsed: null` with an `error`;
  - `wordCount` of the shell fixture is below 50;
  - an `http://` image on an https page lands in `mixedContent`.
- [ ] **Step 3:** Run them. Expected: FAIL. Implement with cheerio and tldts. Run them. Expected: PASS.
- [ ] **Step 4:** Commit with `feat(crawl): url normalization and page extraction`.

---

### Task 7: Crawler

**Files:**
- Create: `src/lib/crawl/robots.ts`, `src/lib/crawl/sitemap.ts`, `src/lib/crawl/crawler.ts`, `tests/lib/crawl/crawler.test.ts`

**Interfaces:**
- Consumes: Task 6.
- Produces:
  - `type FetchLike = (url: string, init?: { redirect?: 'manual'; signal?: AbortSignal; headers?: Record<string,string> }) => Promise<Response>`
  - `interface CrawlOptions { maxPages: number; concurrency?: number /*5*/; delayMs?: number /*1000*/; timeoutMs?: number /*30000*/; maxRedirects?: number /*3*/; maxBytes?: number /*5_000_000*/; fetchImpl?: FetchLike; userAgent?: string /*'HUIbot/1.0 (+https://huiformula.com/bot)'*/ }`
  - `interface CrawlResult { startUrl: string; origin: string; pages: PageSnapshot[]; robotsTxt: { found: boolean; raw: string | null; blocksAll: boolean; blockedAiCrawlers: string[] }; sitemap: { found: boolean; urls: string[]; errors: string[] }; llmsTxt: { found: boolean }; skipped: { url: string; reason: 'robots' | 'non_html' | 'too_large' | 'off_site' | 'cap' | 'error'; detail?: string }[]; blocked: boolean; httpsRedirect: boolean | null }`
  - `crawlSite(startUrl: string, opts: CrawlOptions): Promise<CrawlResult>`

**Behavior:**
- Fetch `/robots.txt` (robots-parser), `/llms.txt`, and the sitemap (from robots `Sitemap:` lines, else `/sitemap.xml`, following sitemap indexes one level deep).
- The seed queue is the start URL, then the sitemap URLs, then discovered internal links, breadth-first.
- Follow redirects manually (up to `maxRedirects`) and record the chain.
- Responses that aren't `text/html` are recorded as skipped with `non_html`.
- Stop reading a body after `maxBytes`. The page is kept, extracted with `truncated: true`, and logged in `skipped` with `too_large`.
- `blockedAiCrawlers` lists which of `GPTBot`, `ClaudeBot`, `PerplexityBot`, `Google-Extended` and `CCBot` the robots rules disallow for `/`.
- `blocked = true` when **no** page returned 2xx and at least one returned 403, 429 or 503, or a known challenge marker (`cf-chl`, `challenge-platform`).
- `httpsRedirect` records whether `http://` of the origin redirects to `https://`. It is `null` if not testable.

- [ ] **Step 1:** Write the tests, with a fake `fetchImpl` serving an in-memory site map:
  - `respects robots disallow`;
  - `stops at maxPages and records cap skips`;
  - `follows up to 3 redirects and records chain; 4th is error`;
  - `skips PDF as non_html`;
  - `truncates 20MB body without throwing` (Review Focus 5);
  - `ignores off-site links`;
  - `seeds from sitemap index`;
  - `marks blocked when every page is 403 with cf challenge` (feeds Review Focus 1);
  - `detects GPTBot disallow`;
  - `delayMs 0 in tests` (pass `delayMs: 0`).
- [ ] **Step 2:** Run them. Expected: FAIL. Implement with a simple promise pool and a per-host last-request timestamp for the delay. Run them. Expected: PASS.
- [ ] **Step 3:** Commit with `feat(crawl): robots-aware capped crawler`.

---

### Task 8: Deterministic checks

**Files:**
- Create: `src/lib/audit/types.ts`, `src/lib/audit/checks/technical.ts`, `onpage.ts`, `content.ts`, `schema.ts`, `images.ts`, `ai-readiness.ts`, `index.ts`, `tests/lib/audit/checks.test.ts`

**Interfaces:**
- Consumes: `CrawlResult`, `PageSnapshot`.
- Produces:
  - `type Category = 'technical' | 'content' | 'onPage' | 'schema' | 'performance' | 'aiReadiness' | 'images'`
  - `type Severity = 'critical' | 'high' | 'medium' | 'low'`
  - `interface Finding { code: string; category: Category; severity: Severity; url: string | null; message: string; evidence: Record<string, unknown> }`
  - `runChecks(crawl: CrawlResult): { findings: Finding[]; measured: Set<Category> }`. A category is in `measured` only when at least one page was checked for it. When `crawl.blocked` or zero pages are 2xx, `measured` is empty.

**Check codes and severities:**

| Category | Code | Rule | Severity |
|---|---|---|---|
| technical | `BROKEN_PAGE` | internal URL status ≥ 400 | high |
| technical | `REDIRECT_CHAIN` | chain length ≥ 2 | medium |
| technical | `NOINDEX_HOME` | start page has noindex (meta or X-Robots-Tag) | critical |
| technical | `NOINDEX_PAGE` | any other page in the sitemap has noindex | high |
| technical | `NO_SITEMAP` | sitemap not found | medium |
| technical | `NO_ROBOTS` | robots.txt not found | low |
| technical | `ROBOTS_BLOCKS_ALL` | `Disallow: /` for `*` | critical |
| technical | `NO_HTTPS` | `httpsRedirect === false` or the start page is http | critical |
| technical | `MIXED_CONTENT` | `mixedContent.length > 0` | medium |
| technical | `MISSING_CANONICAL` | no canonical | low |
| onPage | `MISSING_TITLE` / `DUPLICATE_TITLE` | — | high / medium |
| onPage | `TITLE_LENGTH` | outside 30–60 chars | low |
| onPage | `MISSING_META_DESC` / `DUPLICATE_META_DESC` | — | medium / low |
| onPage | `META_DESC_LENGTH` | outside 70–160 chars | low |
| onPage | `MISSING_H1` / `MULTIPLE_H1` | — | medium / low |
| onPage | `BROKEN_INTERNAL_LINK` | a link to a crawled URL with status ≥ 400 | high |
| content | `THIN_CONTENT` | `wordCount < 300`, excluding the home page and contact/legal URLs (path matches `/(contact|privacy|terms|legal|cart|checkout|login)`) | medium |
| content | `DUPLICATE_CONTENT` | same `contentHash` on ≥ 2 URLs | medium |
| content | `JS_RENDERED_CONTENT` | ≥ 80% of 2xx pages have `wordCount < 50`. It **replaces** every `THIN_CONTENT` finding (Review Focus 2) | high |
| schema | `NO_STRUCTURED_DATA` | no page has valid JSON-LD | medium |
| schema | `INVALID_JSON_LD` | per page with a parse error | high |
| images | `MISSING_ALT` | per page, with the count of images whose alt is null | low (medium when > 5) |
| aiReadiness | `AI_CRAWLERS_BLOCKED` | `blockedAiCrawlers.length > 0`, list in evidence | high |
| aiReadiness | `NO_LLMS_TXT` | `llmsTxt.found === false` | low |

The `performance` category is never measured here (see Task 9).

- [ ] **Step 1:** Write one test per code. Build `CrawlResult` objects with a `makeCrawl(overrides)` helper in the test file. Also write:
  - `JS-rendered site yields one JS_RENDERED_CONTENT and zero THIN_CONTENT` (Review Focus 2);
  - `blocked crawl measures nothing and yields no findings`;
  - `contact page is not thin`.
- [ ] **Step 2:** Run them. Expected: FAIL. Implement one file per category, with `index.ts` composing them. Run them. Expected: PASS.
- [ ] **Step 3:** Commit with `feat(audit): deterministic checks`.

---

### Task 9: Core Web Vitals via PageSpeed Insights

**Files:**
- Create: `src/lib/audit/cwv.ts`, `tests/lib/audit/cwv.test.ts`

**Interfaces:**
- Produces:
  - `type CwvResult = { url: string; status: 'measured'; performanceScore: number; lcpMs: number | null; inpMs: number | null; cls: number | null; source: 'field' | 'lab' } | { url: string; status: 'not_measured'; reason: string }`
  - `fetchCwv(urls: string[], apiKey: string, fetchImpl?: FetchLike): Promise<CwvResult[]>`. It calls the PSI v5 `runPagespeed` with `strategy=mobile`. Field data (`loadingExperience.metrics`) is used when present, otherwise lab (`lighthouseResult.audits`). `performanceScore` is `lighthouseResult.categories.performance.score × 100`.
  - `cwvFindings(results: CwvResult[]): { findings: Finding[]; performanceScore: number | null }`. The score is the mean of the measured results, or `null` when none were measured. The findings are `POOR_LCP` (> 4000ms, high), `POOR_INP` (> 500ms, high) and `POOR_CLS` (> 0.25, medium).
- The URLs are the home page plus up to 4 pages with the most inbound internal links (the caller chooses them).

- [ ] **Step 1:** Write the tests:
  - `parses field data`;
  - `falls back to lab`;
  - `PSI error → not_measured with reason, never 0`;
  - `all not_measured → performanceScore null`;
  - `poor LCP finding`.
- [ ] **Step 2:** Run them. Expected: FAIL. Implement. Run them. Expected: PASS. Commit with `feat(audit): PageSpeed CWV`.

---

### Task 10: AI judgment steps and scoring

**Files:**
- Create: `src/lib/audit/ai-steps.ts`, `src/lib/audit/prompts.ts`, `src/lib/audit/score.ts`, `src/lib/audit/estimate.ts`, `tests/lib/audit/ai-steps.test.ts`, `tests/lib/audit/score.test.ts`

**Interfaces:**
- Consumes: `runAiStep`, `TokenBudget`, `StepRecorder`, `Finding`, `PageSnapshot`.
- Produces:
  - `selectSamplePages(crawl: CrawlResult, n: number): PageSnapshot[]`. It picks the 2xx pages with the most inbound internal links, always includes the home page, and caps each page's body text at 1,500 words when building prompts.
  - The zod schemas `BusinessTypeSchema` (`{ type: 'saas'|'ecommerce'|'local_service'|'publisher'|'agency'|'other'; confidence: number; summary: string }`), `ContentQualitySchema` (`{ pages: { url: string; score: number /*0-100*/; eeat: { experience: number; expertise: number; authority: number; trust: number }; issues: string[] }[] }`), `AiReadinessSchema` (`{ pages: { url: string; score: number; answerFirst: boolean; hasFaq: boolean; issues: string[] }[] }`) and `ActionPlanSchema` (`{ items: { title: string; priority: 'critical'|'high'|'medium'|'low'; effort: 'low'|'medium'|'high'; category: Category; findingCodes: string[]; why: string; how: string }[] }`). Export `type BusinessType = z.infer<typeof BusinessTypeSchema>` and `type ActionPlanItem = z.infer<typeof ActionPlanSchema>['items'][number]`.
  - `runAuditAiSteps(args: { crawl: CrawlResult; findings: Finding[]; model: LanguageModel; budget: TokenBudget; recorder: StepRecorder; runId: string; sampleSize: number }): Promise<{ businessType: BusinessType | null; contentQuality: number | null; aiReadiness: number | null; actionPlan: ActionPlanItem[] | null }>`. Steps run in the order business type → content quality → AI readiness → action plan. A failed or skipped step gives `null` for its output. Never substitute a default.
  - `estimateAuditTokens(pageCount: number, sampleSize: number): number` = `3_000 + sampleSize × 2 × 2_500 + 4_000 + min(pageCount, 100) × 40` (business type + content and AI readiness per page + plan + findings payload). It is recalibrated after the first real runs.
  - `categoryScore(findings: Finding[], category: Category, measured: boolean, aiScore?: number | null): number | null`. It returns null when not measured. Otherwise the deterministic part is `max(0, 100 − Σ deduction)`, with per-finding deductions critical 25, high 10, medium 4, low 1, and each code's total capped at 30. When `aiScore` is a number, the result is the rounded mean of the deterministic part and `aiScore`.
  - `computeScore(cats: Record<Category, number | null>): { score: number | null; partial: boolean; notMeasured: Category[] }`. It uses the weights from Global Constraints, renormalizes over measured categories, rounds, and is `partial` when any category is null. `score` is null when every category is null.
  - The prompts in `prompts.ts` adapt the claude-seo `seo-content` / `seo-geo` / audit-priority guidance. Each system prompt ends with: "Only judge what is in the provided page text. If you cannot judge, lower the score's confidence in `issues`; never invent facts about the site."

- [ ] **Step 1:** Write the score tests:
  - the weights sum to 100;
  - all null gives `{score:null, partial:true}`;
  - only technical = 80 gives `score 80, partial true`;
  - one critical finding gives 75;
  - one code repeated 10× at high is capped at 70;
  - content with `aiScore 60` and deterministic 90 gives 75;
  - `not measured stays null, never 0`.
- [ ] **Step 2:** Write the AI step tests, using the AI SDK mock model (from `ai/test`) through an injected `generate`:
  - `content step failure → contentQuality null and action plan still attempted`;
  - `budget exhausted before action plan → actionPlan null, step skipped_budget`;
  - `sample always contains home page`.
- [ ] **Step 3:** Run them. Expected: FAIL. Implement. Run them. Expected: PASS. Commit with `feat(audit): AI judgment steps and weighted score`.

---

### Task 11: Audit pipeline and Trigger.dev task

**Files:**
- Create: `src/lib/audit/pipeline.ts`, `src/trigger/audit.ts`, `trigger.config.ts`, `tests/lib/audit/pipeline.test.ts`

**Interfaces:**
- Consumes: everything in Tasks 2–10.
- Produces:
  - `interface AuditDeps { db: Db; crawl: typeof crawlSite; fetchCwv: typeof fetchCwv; model: LanguageModel; recorder: StepRecorder; pagespeedKey: string | null; now: () => Date }`
  - `executeAudit(runId: string, deps: AuditDeps): Promise<void>`. It loads the run and site and sets the status to `running`. It crawls with `maxPages` 25 (free) or 100 (paid), then runs the checks, CWV (skipped as `not_measured` when there's no key), and the AI steps (`sampleSize` 3 free, 8 paid). It then scores and writes `pageSnapshots`, `findings` and `auditReports` (with `notMeasured` listing categories plus a human reason each), and sets `succeeded` and `finishedAt`. Any thrown error sets `failed` with a sanitized `error`.
  - When `crawl.blocked` is true, it writes a report with `score: null`, `partial: true` and `notMeasured` reason "Crawl blocked by the site (bot protection or access denied)". It skips the AI steps, so no tokens are spent. The run still `succeeded`. (Review Focus 1.)
  - The Trigger.dev task `audit-run` with payload `{ runId: string }`. It builds the deps from env (`getFreeTierConfig()` for free runs; paid runs throw `"BYOK not yet supported"` until Plan 2) and calls `executeAudit`. Retry: 3 attempts, exponential backoff, **only** for errors marked retryable (429/5xx from a provider or network). The `maxDuration` is 900s.

- [ ] **Step 1:** Write the tests with `createTestDb`, a fake crawl, a fake CWV and a mock model:
  - `happy path writes report with score and succeeded status`;
  - `blocked site → score null, notMeasured explains block, zero AI calls` (Review Focus 1);
  - `crash mid-run → failed with sanitized error and no secret in error column`;
  - `free run crawls with maxPages 25`;
  - `tokensUsed on run equals sum of step tokens`.
- [ ] **Step 2:** Run them. Expected: FAIL. Implement. Run them. Expected: PASS.
- [ ] **Step 3:** Run `pnpm dlx trigger.dev@latest dev` locally and trigger `audit-run` against a seeded run for a real public site. Expected: the run succeeds and an `auditReports` row exists.
- [ ] **Step 4:** Commit with `feat(audit): pipeline and Trigger.dev task`.

---

### Task 12: Auth and the free-audit gate

**Files:**
- Create: `src/lib/auth/auth.ts`, `src/lib/auth/client.ts`, `src/app/api/auth/[...all]/route.ts`, `src/lib/email/send.ts`, `src/lib/free-audit/gate.ts`, `src/app/api/free-audit/route.ts`, `tests/lib/free-audit/gate.test.ts`
- Modify: `src/lib/db/schema.ts` (add the Better Auth tables via its CLI generate), plus a new migration.

**Interfaces:**
- Consumes: `normalizeInputUrl`, the db tables, `estimateAuditTokens`.
- Produces:
  - Better Auth config: email+password with `requireEmailVerification: true`, Google social login, verification emails via Resend (`sendEmail({to, subject, html})` in `src/lib/email/send.ts`). An `accountId` equal to the user id for now (teams are a non-goal).
  - `getSessionUser(headers: Headers): Promise<{ id: string; email: string; emailVerified: boolean } | null>`
  - `type FreeAuditDecision = { kind: 'started'; runId: string } | { kind: 'queued'; runId: string } | { kind: 'denied'; reason: 'email_unverified' | 'domain_used' | 'account_used' | 'ip_limit' | 'invalid_url' }`
  - `requestFreeAudit(args: { db: Db; user: { id: string; emailVerified: boolean }; rawUrl: string; ip: string; now: Date; dailyTokenCap: number; enqueue: (runId: string) => Promise<void> }): Promise<FreeAuditDecision>`. Checks run in this order: verified → URL valid → the domain has never been claimed → the user has never claimed → fewer than 3 claims from this IP in the last 24h. It then creates the site, the run (`mode: 'free'`, `tokenBudget = estimateAuditTokens(25, 3) × 1.5` rounded) and the claim in one transaction. If `platformSpendDaily[today].tokens + tokenBudget > dailyTokenCap`, it is `queued` (the run status stays `queued` and `enqueue` is not called). Otherwise it reserves `tokenBudget` in `platformSpendDaily` and calls `enqueue`: `started`.
  - `POST /api/free-audit { url }` returns the decision as JSON. Denials return 4xx. The IP comes from `x-forwarded-for` (first hop).
  - The Trigger.dev scheduled task `release-queued-free-audits` (hourly) starts queued free runs in FIFO order while today's cap allows, and emails the user "your audit is ready" when each finishes.

- [ ] **Step 1:** Write the gate tests:
  - `unverified denied`;
  - `invalid url denied`;
  - `second claim for www./apex/https variants of same domain denied as domain_used` (Review Focus 3);
  - `second claim by same user denied`;
  - `4th claim from same IP in 24h denied; allowed after 24h`;
  - `over daily cap → queued and enqueue not called`;
  - `under cap → started, enqueue called once, spend reserved`.
- [ ] **Step 2:** Run them. Expected: FAIL. Implement the gate. Run them. Expected: PASS.
- [ ] **Step 3:** Wire up Better Auth and the route, and the hourly release task. Manually sign up locally, verify the email through Resend's test mode, and call `/api/free-audit`. Expected: `started`.
- [ ] **Step 4:** Commit with `feat: auth and free-audit gate`.

---

### Task 13: Landing, progress and report pages

**Files:**
- Create: `src/app/page.tsx` (landing with the URL form), `src/app/(auth)/sign-up/page.tsx`, `src/app/(auth)/sign-in/page.tsx`, `src/app/(auth)/verify/page.tsx`, `src/app/audits/[runId]/page.tsx`, `src/app/api/runs/[runId]/route.ts`, `src/components/report/score-card.tsx`, `src/components/report/category-section.tsx`, `src/components/report/action-plan.tsx`, `src/components/report/metric.tsx`, `tests/components/report.test.tsx`

**Interfaces:**
- Consumes: `auditReports`, `findings`, `runs`, `getSessionUser`.
- Produces:
  - `GET /api/runs/[runId]` → `{ status, tokensUsed, report?: AuditReportView }`. It returns 404 unless the run's site belongs to the session user.
  - `<Metric value={number | null} unit? />` renders "Not measured" for `null`. It is the only way numbers are shown in the report.

**Behavior:**
- **Landing:** the headline is about HUI auditing your site free, with a URL input → if signed out, go to sign-up (keeping the URL in the query) → after verifying, the free audit is requested automatically → redirect to `/audits/[runId]`.
- **Progress view:** poll every 3s, showing the stages (Crawling → Checking → Measuring speed → AI review → Scoring). The queued state shows "High demand: we'll email you when it's ready."
- **Report:** the score card shows "Partial" when needed and lists the not-measured categories with their reasons. The business type comes next. Then come the top 5 quick wins (action-plan items with effort `low`, sorted by priority), then category sections with findings grouped by code and affected URLs collapsed. Then the full action plan. A footer CTA says "Fix these automatically with HUI". In this plan it links to `/pricing`, a placeholder page saying "Coming soon" with an email capture (Plan 2 replaces it).
- **Blocked report:** a clear explanation and how to allow `HUIbot`.

- [ ] **Step 1:** Write the component tests:
  - `Metric null renders "Not measured" not "0"`;
  - `score card shows Partial and lists notMeasured reasons`;
  - `quick wins are low-effort items sorted critical→low, max 5`;
  - `blocked report shows unblock instructions`.
- [ ] **Step 2:** Run them. Expected: FAIL. Implement. Run them. Expected: PASS.
- [ ] **Step 3:** Use the `/run` flow, or start `pnpm dev` and the Trigger dev worker. Submit a real public site end to end and take a screenshot of the report. Expected: a score or "Partial", findings, and an action plan.
- [ ] **Step 4:** Commit with `feat(ui): landing, audit progress and report`.

---

### Task 14: Deploy to production

**Files:**
- Create: `docs/runbook.md` (env vars, deploy commands, how to rotate `HUI_MASTER_KEY`, how to change the free daily cap).

- [ ] **Step 1:** Create the Vercel project, add a Neon Postgres database through the Vercel marketplace, set every `.env.example` variable in Vercel and Trigger.dev, and run the migrations against prod.
- [ ] **Step 2:** Deploy the Trigger.dev tasks (`trigger.dev deploy`). Deploy Vercel. Point `huiformula.com` at Vercel and verify the Resend sending domain on it.
- [ ] **Step 3:** Smoke test on production: sign up with a real inbox, run a free audit on a real site, confirm the report and that `platformSpendDaily` incremented. Expected: all pass.
- [ ] **Step 4:** **Owner actions (Edmond), flagged in the runbook and not code:**
  - publish a privacy policy and terms at `huiformula.com/privacy` and `/terms`. These must disclose that free audits send page text to the configured third-party AI provider, and the `HUI_FREE_*` provider must be one whose terms don't train on API inputs, or else that must be disclosed;
  - then create the Google Cloud OAuth consent screen with the `webmasters.readonly` scope and submit it for verification (Plan 3 needs it; the review takes weeks).
- [ ] **Step 5:** Commit with `docs: production runbook`.
