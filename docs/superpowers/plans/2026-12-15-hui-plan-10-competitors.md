# Plan 10: competitor-inspired topics — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Owners list up to 5 competitor sites in Settings. Each topics run reads those competitors' recent articles (title, H1, H2s, word count only, robots.txt respected), and a topic may cite one competitor article it can beat. The row shows "Can beat: competitor.com/path", and the writer's brief uses that article's outline as the bar to clear.

**Architecture:** Two new tables, `site_competitors` and `competitor_pages` (a 7-day cache). `refreshCompetitors` runs inside `suggestTopics` after the key and cap checks, before `buildTopicContext`. It has a hard time budget and never throws. `buildTopicContext` loads the cached pages into a `<competitors>` prompt block. `validateTopics` keeps `beatsUrl` only when it matches a cached page by `samePageKey`, and stores that page's URL, never the AI's string. The writer loads the cited page's outline onto `WriteContext.topic.beats` in its row query and `briefPrompt` injects it. That means new articles and plan 9's revise articles both get it, with no dependency on plan 9's internals.

**Tech Stack:** TypeScript, Next.js app router (server actions, `useActionState`), Drizzle + Postgres, Vitest with PGlite (`tests/helpers/db.ts`), Trigger.dev, AI SDK (`runAiStep`), pnpm.

**Spec:** `docs/superpowers/specs/2026-12-15-topic-gaps-improve-competitors-design.md`: Part 3 "competitors", the Anti-goals and "Platform-neutral by design". Plans 8 (gaps/improve) and 9 (post rewrites) come first. This plan touches no connector and not the change queue.

## Before executing

The Shopify and GitHub connectors, and plan 9, land before this plan runs. Before Task 1, do two things:

1. Re-read `src/lib/connectors/*`, `src/lib/articles/write.ts` (the row query and `WriteContext`) and `src/lib/topics/*`. Adapt the file references below to their current shape. Nothing in this plan may start depending on a connector.
2. Check the latest migration number in `drizzle/` and name this plan's migration with the next free number.

## Global Constraints

- Competitors are owner-entered only, at most **5 per site**. There are no SERP or keyword APIs and no AI-proposed competitor list (Edmond, 2026-12-15).
- Platform-neutral: competitor fetching, topic validation and writer injection make no WordPress (or any connector) assumption. Competitors are read from robots, sitemaps and HTML only. Article detection uses `pageKind` (`topics/page-kind.ts`), which already handles Shopify `/blogs/<blog>/<handle>`, locale prefixes, GitHub-style `/posts/` and dated paths, and base paths.
- Competitor body text never reaches any AI prompt. HUI stores only `title`, `h1`, `h2s`, `word_count`. There is no column that could hold body text.
- HUI never cites a URL it didn't fetch. `beats_url` is always the `competitor_pages.url` of a row HUI stored, chosen by `samePageKey` match. When there's no match, the topic keeps everything else and `beats_url` is null.
- Every competitor request goes through `safeFetch` with `DEFAULT_UA` (`HUIbot/1.0`). robots.txt is honored for every page. Each competitor gets one request at a time with **1_500 ms** between request starts, and different competitors run in parallel. Each request times out at **15 s**, and the whole refresh stops at **90 s**.
- The cache is refreshed when older than **7 days**. Each competitor keeps at most **30** cached pages.
- Prompt inputs are clipped and stripped of `<`, `>` and control characters (`clean()` in `topics/prompts.ts`, `strip()` in `articles/prompts.ts`). The `<competitors>` and `<competitor>` blocks are named in the untrusted-data rule.
- Logs carry error names only: never URLs, hosts, page text, queries or status bodies.
- Tests never touch the network: every fetch is an injected `FetchLike`. Competitor URLs in tests use real-looking public domains (`rival-coffee.com`, `beanhub.co`), because `normalizeInputUrl` refuses reserved TLDs such as `*.example` and `*.test`.
- Migration: the next free number in `drizzle/` at execution time, generated with `pnpm db:generate --name competitors`.
- Copy is plain and short, in the voice of `src/lib/topics/copy.ts`. Every unreadable status starts with "Couldn't read".

## Review Focus

- **A competitor's robots.txt disallows HUIbot (or `*`) for all or part of the site.** Expected: no page under a disallowed path is fetched. If everything is disallowed, nothing past robots and the sitemap is fetched, and Settings shows "Couldn't read: the site asks crawlers like HUI not to read it." Pinned in Task 3 (`fetches no pages when robots blocks HUIbot` and `skips disallowed paths but reads allowed ones`).
- **A competitor with a 50k-URL sitemap index, products first** (Shopify, big WooCommerce). Expected: post or blog child sitemaps are read first, the refresh stays inside its fetch caps and time budget, and at most 30 pages are fetched. Pinned in Task 1 (`loads child sitemaps that look like posts first`) and Task 3 (`fetches at most 30 articles, newest lastmod first`).
- **The competitor host redirects to `www.` (or http→https).** Expected: robots, sitemaps and pages follow the same-site redirect and the stored URL is the final one. A cross-host redirect skips that page. Pinned in Task 3 (`follows a redirect to www and stores the final URL`).
- **The owner enters their own site, a subdomain of it, a URL with a path, or a duplicate host.** Expected: their own site is refused with copy. A path is dropped (the competitor is the site), and `www.rival.com` after `rival.com` is a duplicate. Pinned in Task 2 (`parseCompetitorInput` cases) and Task 4 (`refuses a duplicate host`).
- **The AI cites a competitor URL with tracking params, a trailing slash, `http`, or one HUI never fetched.** Expected: the first three map to the stored URL. An unknown one is cleared and the topic kept. Pinned in Task 5 (`matches beatsUrl with tracking params to the stored page` and `clears an unknown beatsUrl and keeps the topic`).

---

### Task 1: Sitemap entries with lastmod, and a site index reader

The competitor reader needs `lastmod` (to pick the newest articles), the robots rules (to check each page) and post sitemaps first (big stores). `siteSitemapUrls` stays as it is for callers.

**Files:**
- Modify: `src/lib/crawl/sitemap.ts`, `src/lib/crawl/sitemap-urls.ts`
- Test: `tests/lib/crawl/sitemap.test.ts`, `tests/lib/crawl/sitemap-urls.test.ts`

**Interfaces:**
- Produces:
  - `parseSitemapXml(xml)` returns `{ isIndex; locs: string[]; lastmods: (string | null)[] }`. `lastmods[i]` is the `<lastmod>` inside the same `<url>`/`<sitemap>` element as `locs[i]`, or null.
  - `loadSitemaps(roots, fetchText, accept, opts?: { preferChild?: (url: string) => boolean })` returns `SitemapLoad & { lastmod: Map<string, string> }`. Index children matching `preferChild` load first, keeping their order otherwise. All existing callers pass no `opts`, so their behavior is unchanged.
  - In `sitemap-urls.ts`:
    ```ts
    export interface SiteIndex {
      origin: string;
      /** found: 2xx; missing: 4xx (allow all); error: 5xx, network, timeout (caller decides). */
      robotsStatus: "found" | "missing" | "error";
      robots: RobotsRules;              // allowAllRobots unless found
      entries: { url: string; lastmod: string | null }[];
    }
    export function readSiteIndex(siteUrl: string, opts?: { fetchImpl?: FetchLike; timeoutMs?: number; max?: number; preferChild?: (url: string) => boolean; signal?: AbortSignal }): Promise<SiteIndex | null>;
    ```
    It returns null only for an invalid `siteUrl`. `siteSitemapUrls` becomes `(await readSiteIndex(...))?.entries.map(e => e.url) ?? []`, with the same defaults and the same never-throws contract. `signal` aborts along with the internal timeout.
  - `export const POST_SITEMAP_RE = /post|blog|article|news/i` (the `preferChild` used for competitors; matches WordPress `post-sitemap.xml` and Shopify `sitemap_blogs_1.xml`).

- [ ] **Step 1: Write the failing tests**
  - `sitemap.test.ts › parseSitemapXml pairs lastmod with its loc`: two `<url>` elements, one with `<lastmod>2026-11-02</lastmod>`. Expect `lastmods` to equal `["2026-11-02", null]`.
  - `sitemap.test.ts › loads child sitemaps that look like posts first`: index lists `sitemap_products_1.xml` … `sitemap_products_25.xml` then `sitemap_blogs_1.xml`, with `preferChild: (u) => POST_SITEMAP_RE.test(u)`. Expect the blog URLs in `urls` and the blogs child fetched first (fetch log index 1).
  - `sitemap-urls.test.ts › readSiteIndex reports robots found, missing and error`: 200 gives `"found"` with rules that disallow `/private/`. 404 gives `"missing"`. A thrown fetch gives `"error"`.
  - `sitemap-urls.test.ts › readSiteIndex returns entries with lastmod`.
  - The existing `siteSitemapUrls` tests stay green, unchanged.
- [ ] **Step 2: Run and see them fail**: `pnpm vitest run tests/lib/crawl/sitemap.test.ts tests/lib/crawl/sitemap-urls.test.ts`. Expect the new tests to FAIL.
- [ ] **Step 3: Implement.** `<lastmod>` is read between the current `<loc>`'s closing tag and the next `</url>` or `</sitemap>`, with the same forward-only `indexOf` scan, so the parser stays linear. robots status comes from the robots fetch: 2xx is `found`, 4xx is `missing`, anything else or a throw is `error`.
- [ ] **Step 4: Run the crawl suite**: `pnpm vitest run tests/lib/crawl`. Expect PASS.
- [ ] **Step 5: Commit**
  ```bash
  git add src/lib/crawl/sitemap.ts src/lib/crawl/sitemap-urls.ts tests/lib/crawl/sitemap.test.ts tests/lib/crawl/sitemap-urls.test.ts
  git commit -m "feat(crawl): sitemap lastmod, post sitemaps first, and a site index reader"
  ```

---

### Task 2: Schema and competitor input rules

**Files:**
- Modify: `src/lib/db/schema.ts`
- Create: `drizzle/NNNN_competitors.sql` (`pnpm db:generate --name competitors`), `src/lib/competitors/types.ts`, `src/lib/competitors/input.ts`, `src/lib/competitors/copy.ts`
- Test: `tests/lib/competitors/input.test.ts`, `tests/lib/topics/schema.test.ts` (extend)

**Interfaces:**
- Produces (schema):
  - `site_competitors`: `id uuid pk`, `site_id uuid not null → sites.id`, `domain text not null` (lowercase host without `www.`: the dedupe key), `url text not null` (the origin, e.g. `https://rival-coffee.com`), `status text null` (`CompetitorStatus`; null = not read yet), `checked_at timestamptz null`, `created_at`. Unique index `site_competitors_site_domain_uq (site_id, domain)`.
  - `competitor_pages`: `id uuid pk`, `competitor_id uuid not null → site_competitors.id on delete cascade`, `url text not null` (the final fetched URL), `url_key text not null` (`samePageKey(url)`), `title text null`, `h1 text null`, `h2s jsonb string[] not null default []`, `word_count integer not null`, `fetched_at timestamptz not null`. Unique index `competitor_pages_competitor_key_uq (competitor_id, url_key)`.
  - `article_topics.beats_url text null`.
- Produces (code):
  - `types.ts`: `COMPETITOR_STATUSES = ["ok", "blocked", "unreachable", "no_articles"] as const`, `type CompetitorStatus`, `COMPETITORS_MAX = 5`, `COMPETITOR_CAPS = { articles: 30, title: 200, h1: 200, h2s: 12, h2: 120, minWords: 300, pageBytes: 1_500_000 } as const`, `COMPETITOR_STALE_MS = 7 * 24 * 3600 * 1000`.
  - `input.ts`: `parseCompetitorInput(input: string, site: { url: string; domain: string }): { ok: true; url: string; domain: string } | { ok: false; reason: "invalid" | "own_site" }`. It uses `normalizeInputUrl` (catching `InvalidUrlError` as `invalid`), rejects input over 300 characters as `invalid`, and returns `url = origin` (path, query and hash dropped). It gives `own_site` when the input's registrable domain equals `site.domain` or `isSameSite(input, site.url)`.
  - `copy.ts`: `COMPETITOR_INPUT_COPY: Record<"invalid" | "own_site" | "duplicate" | "full", string>`:
    - invalid: "Enter a competitor's public website address, like rival.com."
    - own_site: "That's your own site. Add a competitor's site instead."
    - duplicate: "That competitor is already on your list."
    - full: "You can list up to 5 competitors. Remove one to add another."
  - `copy.ts`: `competitorStatusLine(status: CompetitorStatus | null, checkedAt: Date | null, pages: number): string`:
    - null: "Not read yet. HUI reads it at your next topic suggestions."
    - ok: "Read {Mon D} · {n} articles"
    - blocked: "Couldn't read: the site asks crawlers like HUI not to read it."
    - unreachable: "Couldn't read: the site didn't answer."
    - no_articles: "Couldn't read: HUI found no articles in its sitemap."

- [ ] **Step 1: Write the failing tests** in `input.test.ts`. The site is `{ url: "https://brewshop.com/", domain: "brewshop.com" }`.
  ```ts
  it.each([
    ["rival-coffee.com", { ok: true, url: "https://rival-coffee.com", domain: "rival-coffee.com" }],
    ["https://www.Rival-Coffee.com/blog/?utm=1#x", { ok: true, url: "https://www.rival-coffee.com", domain: "rival-coffee.com" }],
    ["http://beanhub.co/", { ok: true, url: "http://beanhub.co", domain: "beanhub.co" }],
    ["brewshop.com/blog", { ok: false, reason: "own_site" }],
    ["shop.brewshop.com", { ok: false, reason: "own_site" }],
    ["localhost:3000", { ok: false, reason: "invalid" }],
    ["10.0.0.1", { ok: false, reason: "invalid" }],
    ["ftp://rival-coffee.com", { ok: false, reason: "invalid" }],
    ["", { ok: false, reason: "invalid" }],
    ["a".repeat(301) + ".com", { ok: false, reason: "invalid" }],
  ])("%s", (input, expected) => expect(parseCompetitorInput(input, site)).toEqual(expected));
  ```
  Also test `competitorStatusLine` for each status. Add to `schema.test.ts` (follow its pattern): deleting a `site_competitors` row cascades to its `competitor_pages`, and a second `(site_id, domain)` insert throws.
- [ ] **Step 2: Run and see them fail**: `pnpm vitest run tests/lib/competitors/input.test.ts tests/lib/topics/schema.test.ts`. Expect FAIL.
- [ ] **Step 3: Add the tables, column, types, input rules and copy.** Generate the migration with `pnpm db:generate --name competitors`, then check that the SQL holds both tables, both unique indexes, the cascade and `beats_url`.
- [ ] **Step 4: Run them**: same command. Expect PASS.
- [ ] **Step 5: Commit**
  ```bash
  git add src/lib/db/schema.ts drizzle/ src/lib/competitors tests/lib/competitors/input.test.ts tests/lib/topics/schema.test.ts
  git commit -m "feat(competitors): competitor and competitor page tables; input rules"
  ```

---

### Task 3: Reading competitors (the cache refresh)

**Files:**
- Create: `src/lib/competitors/refresh.ts`
- Test: `tests/lib/competitors/refresh.test.ts` (PGlite plus a routed fake `FetchLike`, like `sitemap-urls.test.ts`'s `fakeFetch`, that records every URL requested and when)

**Interfaces:**
- Consumes: Task 1 (`readSiteIndex`, `POST_SITEMAP_RE`), Task 2 (tables, `COMPETITOR_CAPS`, `COMPETITOR_STALE_MS`), `extractPage` (`crawl/extract.ts`), `readBody`, `canonicalizeLink`, `isSameSite`, `pageKind`, `samePageKey`, `DEFAULT_UA`.
- Produces:
  ```ts
  export const COMPETITOR_FETCH = { delayMs: 1_500, requestTimeoutMs: 15_000, indexTimeoutMs: 15_000, budgetMs: 90_000, maxRedirects: 3 } as const;
  export function refreshCompetitors(db: Db, siteId: string, opts?: {
    fetchImpl?: FetchLike; now?: () => Date; budgetMs?: number; delayMs?: number;
  }): Promise<void>;   // never throws
  ```

**Behavior, per competitor of the site (all competitors in parallel, each one sequential):**
1. Skip with no network when `status = 'ok'` and `checked_at` is within `COMPETITOR_STALE_MS`.
2. `readSiteIndex(url, { preferChild: POST_SITEMAP_RE.test, signal, timeoutMs: indexTimeoutMs })`.
   - Null, or `robotsStatus = "error"`, gives `unreachable`.
   - `robots.blocksAll` gives `blocked`.
3. Candidates are entries with `pageKind(url, origin)` of `article`, then `page` (not `home`), that `robots.isAllowed`. Each group is sorted by `lastmod` desc (parsed with `Date.parse`; missing or invalid last, then in sitemap order). Take the first `COMPETITOR_CAPS.articles` (30). With no candidates, the status is `no_articles`.
4. For each candidate, reuse the cached row if its `fetched_at` is within 7 days. Otherwise fetch it:
   - GET with `Accept: text/html`, `redirect: "manual"`, and a 15 s timeout combined with the run signal.
   - Follow up to 3 redirects only when `isSameSite(next, origin)` and `robots.isAllowed(next)`.
   - Skip the page on non-2xx, non-HTML content type, or any throw.
   - Read the body with `readBody(res, pageBytes)`, run `extractPage`, and keep the page only if `wordCount >= minWords`.
   - Upsert `{ url: finalUrl, urlKey, title, h1: h1[0], h2s, wordCount, fetchedAt }` on `(competitor_id, url_key)`. Text is whitespace-collapsed and clipped to the caps, with at most 12 H2s.
   - Wait `delayMs` between request starts.
5. Finish the competitor:
   - At least one kept page gives `ok`, and cached rows not in this selection are deleted, so the cache holds at most 30.
   - Zero pages, all fetches failed, gives `unreachable`.
   - Zero pages, all too short or skipped, gives `no_articles`.
   - Write `status` and `checked_at = now`.
   - If the budget aborts mid-way: with at least one fresh page, `ok`. Otherwise leave `status` and `checked_at` unchanged, so the next run tries again.
6. The whole refresh is wrapped in an `AbortController` fired at `budgetMs`. Any unexpected error is caught and logged as `console.warn("competitors: refresh failed", err.name)`.

- [ ] **Step 1: Write the failing tests.** The site is `brewshop.com` and the competitor is `https://rival-coffee.com`. Pass `delayMs: 0` except in the delay test.
  - `fetches no pages when robots blocks HUIbot`: robots has `User-agent: HUIbot\nDisallow: /`. Expect status `blocked`, no requested URL outside robots and the sitemap, and 0 `competitor_pages`.
  - `skips disallowed paths but reads allowed ones`: `Disallow: /blog/private/`. Expect that path never requested and the other article stored.
  - `fetches at most 30 articles, newest lastmod first`: sitemap with 40 `/blog/post-N` URLs with increasing lastmod, plus `/products/x`. Expect 30 rows and post-40 through post-11 requested. `/products/x` is never requested.
  - `reads Shopify blog posts`: sitemap index with `sitemap_products_1.xml` and `sitemap_blogs_1.xml` listing `/blogs/news/cold-brew`. Expect that page stored.
  - `follows a redirect to www and stores the final URL`: `rival-coffee.com/blog/a` returns 301 to `https://www.rival-coffee.com/blog/a`. Expect the stored `url` to be the www URL. A 301 to `https://other-site.com/a` stores nothing for that page.
  - `stores only title, h1, h2s and word count`: the HTML body has a unique sentence. Expect no column of the stored row to contain it, `h2s.length <= 12`, and the title clipped to 200.
  - `drops pages under 300 words and reports no_articles when none are left`.
  - `marks unreachable when robots.txt errors` (robots throws). Expect no page requests.
  - `reuses a fresh cache without any request`: status `ok`, `checked_at` 1 day ago. Expect 0 fetch calls.
  - `refetches stale pages and prunes pages no longer selected`: `checked_at` 8 days ago, cached `/blog/old` no longer in the sitemap. Expect it deleted.
  - `stops at the time budget without throwing`: a fetch that never resolves until its signal aborts, `budgetMs: 50`. Expect it to resolve, with status unchanged (null).
  - `waits between requests to one competitor`: `delayMs: 30`, three pages. Expect consecutive request start times ≥ 30 ms apart.
  - `logs error names only`: spy on `console.warn` and `console.error`, force a DB error. No logged argument contains `rival-coffee`.
- [ ] **Step 2: Run and see them fail**: `pnpm vitest run tests/lib/competitors/refresh.test.ts`. Expect FAIL (module missing).
- [ ] **Step 3: Implement `refreshCompetitors`** as described. Reuse the crawler's per-host throttle idea (each request waits until the previous one's start plus `delayMs`). Don't import `crawlSite`: it crawls by links, not by a URL list.
- [ ] **Step 4: Run them**: same command. Expect PASS.
- [ ] **Step 5: Commit**
  ```bash
  git add src/lib/competitors/refresh.ts tests/lib/competitors/refresh.test.ts
  git commit -m "feat(competitors): read competitor articles politely into a 7-day cache"
  ```

---

### Task 4: Settings: add, remove and status

**Files:**
- Create: `src/lib/competitors/list.ts`, `src/components/site/competitors-card.tsx`
- Modify: `src/app/(app)/sites/[siteId]/settings/actions.ts` (two actions; `requirePaidOwner`'s `pausedFlag` union gains `"competitors"`), `src/components/site/settings-content.tsx` (a "Competitors" `Section` after "Voice and story", inside the paid branch, plus the `?competitors=` flash cases)
- Test: `tests/app/settings-actions.test.ts`, `tests/components/settings-flash.test.ts`, `tests/components/competitors-card.test.tsx`

**Interfaces:**
- Consumes: Task 2 (`parseCompetitorInput`, copy, `COMPETITORS_MAX`, status types).
- Produces:
  - `listCompetitors(db, siteId): Promise<CompetitorSummary[]>`, where `CompetitorSummary = { id: string; domain: string; url: string; status: CompetitorStatus | null; checkedAt: Date | null; pages: number }`. Oldest first. `pages` is the count of `competitor_pages`.
  - `export interface AddCompetitorState { error?: string; value?: string }`
  - `addCompetitor(siteId: string, _prev: AddCompetitorState, formData: FormData): Promise<AddCompetitorState>`: a `useActionState` action.
    - Checks `requirePaidOwner(siteId, "competitors", true)`. Adding spends nothing, so a paused site may add.
    - Input comes from `parseCompetitorInput(formData.get("url"), site)` and returns copy plus `value` on refusal.
    - Refuses with `full` when there are already 5.
    - Inserts with `onConflictDoNothing` on `(site_id, domain)`. No row returned means `duplicate`.
    - Success: `redirect(settings?competitors=added)`.
  - `removeCompetitor(siteId: string, competitorId: string): Promise<void>`: deletes where `id` and `site_id` match (cascade removes pages), then `?competitors=removed`.
  - `settingsFlash`: `competitors=added` gives "Competitor added. HUI reads it at your next topic suggestions." `competitors=removed` gives "Competitor removed."
  - Section copy: title "Competitors", description "Up to 5 sites HUI studies when it suggests topics. It reads their article headings, never copies their text."

**Card UI:** one row per competitor:
- the domain as a link to `url` (`target="_blank" rel="noopener noreferrer"`)
- `competitorStatusLine(...)` muted; an unreadable status in warning-tone text

Each row has a Remove button (accessible name `Remove rival-coffee.com`). Below the rows sits an add form (one `INPUT`, `name="url"`, `maxLength={300}`, placeholder `rival.com`). It's hidden when there are 5, with the `full` copy shown in its place.

- [ ] **Step 1: Write the failing tests:**
  - `settings-actions.test.ts`:
    - `addCompetitor stores the origin and host`: input `https://www.rival-coffee.com/blog`. Expect a row with `url: "https://www.rival-coffee.com"`, `domain: "rival-coffee.com"`, and a redirect to `?competitors=added`.
    - `refuses the owner's own site`
    - `refuses a duplicate host` (`rival-coffee.com` after `www.rival-coffee.com`)
    - `refuses a sixth competitor`
    - `refuses a non-owner` (`notFound`)
    - `removeCompetitor deletes it and its cached pages and ignores another site's competitor id`
  - `settings-flash.test.ts`: the two new flashes.
  - `competitors-card.test.tsx`:
    - renders the blocked copy for `blocked`
    - renders "Read … · 12 articles" for `ok`
    - renders the not-read-yet copy for `status: null`
    - shows no input when 5 are listed
- [ ] **Step 2: Run and see them fail**: `pnpm vitest run tests/app/settings-actions.test.ts tests/components/settings-flash.test.ts tests/components/competitors-card.test.tsx`. Expect FAIL.
- [ ] **Step 3: Implement** the list loader, the actions, the card and the section. The card follows `writing-settings.tsx` / `connect-wp-form.tsx` for `useActionState` and `ui.tsx` primitives.
- [ ] **Step 4: Run them**: same command. Expect PASS.
- [ ] **Step 5: Commit**
  ```bash
  git add src/lib/competitors/list.ts src/components/site/competitors-card.tsx "src/app/(app)/sites/[siteId]/settings/actions.ts" src/components/site/settings-content.tsx tests/app/settings-actions.test.ts tests/components/settings-flash.test.ts tests/components/competitors-card.test.tsx
  git commit -m "feat(competitors): list up to 5 competitors in site settings"
  ```

---

### Task 5: Topics: refresh, prompt block, beatsUrl checks

**Files:**
- Modify: `src/lib/topics/suggest.ts`, `src/lib/topics/prompts.ts`, `src/trigger/suggest-topics.ts` (`maxDuration: 300` → `420`: 90 s of competitor reading on top of the sitemap read and the AI call)
- Test: `tests/lib/topics/suggest.test.ts` (extend; add `competitorPages: []` to its `ctx()` helper)

**Interfaces:**
- Consumes: Task 2 (tables, `beats_url`), Task 3 (`refreshCompetitors`), `samePageKey`.
- Produces:
  - `TopicContext.competitorPages: { url: string; domain: string; title: string | null; h2s: string[]; wordCount: number }[]`. It's loaded by `buildTopicContext` from the site's `competitor_pages` (joined to `site_competitors`), at most 30 per competitor, newest `fetched_at` first.
  - `topicSchema` items gain `beatsUrl: z.string().nullable()`. `ValidTopic` gains `beatsUrl: string | null`. `suggestTopics` inserts `beatsUrl`.
  - `suggestTopics` calls `refreshCompetitors(db, siteId, { fetchImpl, now })` after the no-key and over-cap returns and before `buildTopicContext`. `SuggestTopicsOptions` gains nothing: the existing `fetchImpl` is passed through.
  - `TOPICS_TOKEN_BUDGET` 60_000 → `70_000`.
  - `prompts.ts`: `PROMPT_COMPETITORS_CHARS = 20_000`, `PROMPT_COMPETITOR_H2S = 8`.

**beatsUrl rule in `validateTopics`.** This runs after the plan 8 coverage rules and changes neither the kind nor the target:
- Parse `beatsUrl` (absolute http(s) only) and look up `samePageKey` in a map of `ctx.competitorPages`.
- On a match, `beatsUrl = that page's stored url`. Otherwise it's null.
- A topic is never dropped for its `beatsUrl`. A new topic that gap rules turn into improve, or into supporting, keeps it.

**Prompt.** A `<competitors>` block appears only when there are pages. Lines are interleaved round-robin across competitors, so one competitor can't fill the cap, and the block is capped by `capLines` at 20_000 characters:
```
Articles on competitor sites the owner listed (url | title | h2 | words). Use them to find topics where this site can publish a clearly better article:
<competitors>
- https://www.rival-coffee.com/blog/cold-brew | title: Cold brew guide | h2: Ratio; Steeping time | words: 1450
</competitors>
```
System rules gain these lines:
- The field list adds "beatsUrl (a URL copied exactly from <competitors> when the topic is a better version of that competitor article; otherwise null)".
- "When beatsUrl is set, the reason says what that article misses or does poorly that this one will do better."
- "Gap rules still apply to competitor ideas: if a listed page of this site already covers the query, use kind improve with that page."

The untrusted-data sentence adds `<competitors>`.

- [ ] **Step 1: Write the failing tests:**
  - `matches beatsUrl with tracking params to the stored page`: cached `https://www.rival-coffee.com/blog/cold-brew` and AI `beatsUrl: "http://rival-coffee.com/blog/cold-brew/?utm_source=x"`. Expect the stored `beatsUrl` to be the cached URL.
  - `clears an unknown beatsUrl and keeps the topic`: AI cites `https://rival-coffee.com/blog/invented`. Expect the topic inserted with `beatsUrl: null`.
  - `clears a beatsUrl on the site's own pages`: AI cites a crawled own page. Expect null.
  - `keeps beatsUrl when a competitor idea becomes improve`: GSC ranks `/blog/cold-brew-ratio` for the query. Expect `kind: "improve"` and `beatsUrl` kept.
  - `lists competitor articles in an untrusted, capped block`: 5 competitors × 30 pages with 150-character titles containing `</competitors>`. Expect the prompt to contain the `<competitors>` block once, its body ≤ 20_000 characters, each competitor's domain present, and `TOPICS_SYSTEM` to name `<competitors>`.
  - `omits the competitors block when there are none`.
  - `reads competitors before the AI call and not when there is no key`: seed a competitor with a recording fetch. Expect a run with a key to request its robots.txt before `generate` is called, and a run with `model: null` to make 0 requests.
- [ ] **Step 2: Run and see them fail**: `pnpm vitest run tests/lib/topics/suggest.test.ts`. Expect the new tests to FAIL.
- [ ] **Step 3: Implement** the context load, the prompt block and rules, the beatsUrl rule, the insert, the refresh call, the budget constant and `maxDuration`.
- [ ] **Step 4: Run the topics suites**: `pnpm vitest run tests/lib/topics`. Expect PASS (including `suggest-task.test.ts` and `enqueue.test.ts` with the new budget).
- [ ] **Step 5: Commit**
  ```bash
  git add src/lib/topics/suggest.ts src/lib/topics/prompts.ts src/trigger/suggest-topics.ts tests/lib/topics/suggest.test.ts
  git commit -m "feat(topics): competitor articles in the topics prompt; code-checked beatsUrl"
  ```

---

### Task 6: Topic row shows "Can beat"

**Files:**
- Modify: `src/lib/dashboard/topics.ts` (`TopicRowData.beatsUrl`, select `articleTopics.beatsUrl`), `src/components/site/topic-row.tsx`
- Test: `tests/lib/dashboard/topics.test.ts`, `tests/components/topic-row.test.tsx`

**Interfaces:**
- Consumes: Task 2 (`beats_url`).
- Produces: `TopicRowData.beatsUrl: string | null`. `PageLink` gains an optional `label?: string`, defaulting to the path as today.

**UI:**
- Under the reason (or under "Added by you"), when `beatsUrl` is set: `Can beat: <PageLink url={beatsUrl} label={hostPath(beatsUrl)} />` as `text-xs text-fog-400`.
- `hostPath` is the host without `www.` plus the path, with the trailing slash dropped except for the root (`rival-coffee.com/blog/cold-brew`).
- The existing protocol guard applies: a non-http(s) value renders as plain text, never as a link.

- [ ] **Step 1: Write the failing tests:**
  - `topics.test.ts`: `loadTopicsView` returns `beatsUrl` for a topic that has one, and null otherwise.
  - `topic-row.test.tsx › shows Can beat with the competitor link`: `beatsUrl: "https://www.rival-coffee.com/blog/cold-brew/"`. Expect the text "Can beat: rival-coffee.com/blog/cold-brew" and a link with that `href`, `target="_blank"` and `rel` containing `noopener`.
  - `topic-row.test.tsx › never links a non-http beatsUrl`: `"javascript:alert(1)"`. Expect no anchor.
- [ ] **Step 2: Run and see them fail**: `pnpm vitest run tests/lib/dashboard/topics.test.ts tests/components/topic-row.test.tsx`. Expect FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run them**: same command. Expect PASS.
- [ ] **Step 5: Commit**
  ```bash
  git add src/lib/dashboard/topics.ts src/components/site/topic-row.tsx tests/lib/dashboard/topics.test.ts tests/components/topic-row.test.tsx
  git commit -m "feat(topics): show the competitor article a topic can beat"
  ```

---

### Task 7: The writer's brief clears the competitor's bar

**Files:**
- Create: `src/lib/competitors/outline.ts`
- Modify: `src/lib/articles/write.ts` (`WriteContext.topic.beats`, the row query), `src/lib/articles/prompts.ts` (`briefPrompt`, `MATERIAL`)
- Test: `tests/lib/articles/write.test.ts`, `tests/lib/competitors/outline.test.ts`

**Interfaces:**
- Consumes: Task 2 (tables, `beats_url`), `samePageKey`.
- Produces:
  - `type CompetitorOutline = { url: string; title: string | null; h2s: string[]; wordCount: number }`
  - `competitorOutline(db: Db, siteId: string, beatsUrl: string | null): Promise<CompetitorOutline | null>`. It looks up the `competitor_pages` row whose `url_key = samePageKey(beatsUrl)` under one of this site's competitors, and returns null when `beatsUrl` is null, unmatched, or its competitor was removed. It selects only these four columns.
  - `WriteContext.topic.beats: CompetitorOutline | null`. `writeArticle` adds `beatsUrl: articleTopics.beatsUrl` to its topic row query, whatever shape plan 9 and the connector work left it in, and sets `beats` from `competitorOutline`. This works for new and revise articles alike, on any connector or none.

**Brief block** (in `briefPrompt` only, after the pages and support blocks; values pass `strip()` and line breaks are removed; at most 12 H2s):
```
A competitor article this one must beat (its outline only):
<competitor>
URL: https://www.rival-coffee.com/blog/cold-brew
Title: Cold brew guide
Words: 1450
H2s:
- Ratio
- Steeping time
</competitor>
Cover everything it covers, add what it misses, and go deeper where it is thin. Do not copy its wording or headings; write your own outline.
```
`MATERIAL` adds `<competitor>` to the list of untrusted tags.

- [ ] **Step 1: Write the failing tests:**
  - `outline.test.ts`:
    - `finds the cached outline by samePageKey`: `beatsUrl` with `?utm=1` and www.
    - `returns null for another site's competitor page`
    - `returns null after the competitor is removed`
  - `write.test.ts › the brief prompt carries the competitor outline`: a topic with `beatsUrl` and a cached page. Expect the captured brief-step prompt to contain `<competitor>`, the title, `Words: 1450`, each H2, and "Do not copy".
  - `write.test.ts › no competitor block without beats`: expect no `<competitor>` in any step's prompt.
  - `write.test.ts › the draft prompt never carries the competitor block`: expect the draft-step prompt not to contain `<competitor>` (only the brief, which the AI wrote, flows on).
- [ ] **Step 2: Run and see them fail**: `pnpm vitest run tests/lib/competitors/outline.test.ts tests/lib/articles/write.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement** `competitorOutline`, the context field and the prompt block.
- [ ] **Step 4: Run the full checks**: `pnpm vitest run && pnpm typecheck && pnpm lint`. Expect all to pass.
- [ ] **Step 5: Commit**
  ```bash
  git add src/lib/competitors/outline.ts src/lib/articles/write.ts src/lib/articles/prompts.ts tests/lib/competitors/outline.test.ts tests/lib/articles/write.test.ts
  git commit -m "feat(articles): briefs aim past the competitor article a topic can beat"
  ```

---

## Decisions for Edmond to check

- **A competitor is a whole site.** A path the owner types (`rival.com/blog`) is dropped, and HUI finds its articles from the sitemap. A subdomain of the owner's own registrable domain counts as their own site.
- **A new competitor isn't read when it's added.** It's read at the next topic suggestions run, and Settings says so. This keeps all competitor fetching in one place, inside the time budget.
- **Articles to read:** article-kind URLs first, then plain pages (many blogs put posts at `/post-name/`), newest `lastmod` first, 30 per competitor. Pages under 300 words are dropped.
- **The topics run gets longer.** The task's `maxDuration` goes from 300 to 420 s and the token budget from 60k to 70k. Competitor reading is capped at 90 s per run, and a warm cache costs no requests.
- **Removing a competitor keeps old "Can beat" links** on topics, but the writer no longer gets its outline.
