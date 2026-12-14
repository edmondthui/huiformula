# HUI — Dashboard, review queue, articles, WordPress + Shopify connectors — Design

Status: approved approach (Edmond, 2026-12-13). **Shopify is on hold** (Edmond, 2026-12-13): this round builds the dashboard, review queue, articles and the WordPress + manual connectors; the Shopify sections below are kept as the design for a later round, not built now. Extends `2026-12-11-mvp-design.md` (the MVP spec); where this document is silent, the MVP spec governs.

## Intent and why

HUI has a live free audit and a live daily check (Plans 1 and 3), but a signed-in owner has nowhere to go: no sites list, no controls, the daily readout page is reachable only by URL or email link, and the Search Console query data HUI already stores is not shown as "what am I ranking for". Nothing yet changes a customer's site.

Edmond wants the product HUI is meant to be: a signed-in dashboard from which an owner runs HUI for each site — sees the search terms they rank for, controls the daily loop, and reviews and applies the work HUI proposes: **fixes to existing pages, products and articles, and new articles**, applied with one click to **WordPress and Shopify**. Edmond's own sites are the first users: **huiformula.com** (the HUI app itself, managed in manual mode), **coffeeinformer.com** (WordPress — the WordPress connector's test site) and **Snack Plushies** (Shopify).

## Goals

1. **Dashboard** a signed-in owner lands on after sign-in: sites list → site workspace with tabs for Overview, Rankings, Daily loop, Review queue, Articles, Settings.
2. **Rankings:** the search terms each site ranks for, from the Search Console data HUI already stores.
3. **Loop control:** turn daily checks on/off, set hour and timezone, see run history and the next run — on screen instead of the operator script.
4. **Bring-your-own AI key** (MVP spec §2, §3) so AI work runs on the customer's key, never HUI's (the free audit stays on HUI's key).
5. **One review queue** of change items (MVP spec §8): fixes and new articles, current vs proposed, approve / edit-then-approve / reject / bulk approve, per-site per-type auto switches (all off by default), apply, stale check, rollback.
6. **Fixes to existing content:** SEO title, meta description, image alt text, broken internal link fix, canonical, and a rewritten section of an existing article/page/product description (`content_edit`).
7. **Article engine** (MVP spec §9): topics → brief → draft → self-review → SEO pass → queue → publish.
8. **Connectors** behind one interface (this round: WordPress and manual; Shopify on hold): **WordPress** (Application Password + REST + HUI companion plugin, MVP spec §4), **Shopify** (a HUI Shopify app installed via OAuth), and **manual** for every other site ("copy this", verified by the next daily check).

## Non-goals

- Stripe billing and the subscription gate. Until it ships, every paid feature is gated by a **beta allow-list** (`HUI_BETA_EMAILS`, same pattern as `HUI_GSC_BETA_EMAILS`); the entitlement seam from Plan 3 (`isSiteEntitled`) stays the single gate so billing slots in later.
- **Shopify — on hold.** The connector interface and `connections` table are designed so Shopify can be added later without rework; until then Shopify sites (including Snack Plushies) use manual mode.
- Wix / Webflow / Squarespace connectors (they get manual mode).
- Paid keyword or rank data (DataForSEO etc.). Rankings come only from Search Console.
- Featured images, teams, agency workspaces, white-label (unchanged from MVP spec).
- The Shopify **App Store** version (embedded admin app, install started from Shopify, Shopify Billing). Deferred to its own later step once Edmond decides Shopify pricing; this work builds only the single-store app for Snack Plushies.

## Anti-goals (carried from the MVP spec, binding)

- A change goes live without approval while that type's auto switch is off.
- Unexpected spend on the customer's AI key (unbounded loops, multiplying retries, runs far above estimate).
- Fabricated data: a missing metric shown as 0, invented positions, guessed scores.
- Scaled thin / AI-spam content; false claims; keyword stuffing.
- Leaking AI keys, WordPress passwords, Shopify tokens or Google tokens in logs, errors, UI or client payloads.
- An applied change that cannot be undone, or an apply that overwrites an edit the owner made after the proposal (stale check).

## Constraints

- Stack as built: Next.js 16 App Router (cacheComponents), Drizzle + Postgres (Neon), Trigger.dev v4 workers, Resend, Vercel. Deploy order: migration → worker → web.
- Per-site cost discipline from Plan 3 still applies: HUI's own infra cost per site stays near $0.10/month for the loop; AI cost is on the customer's key and bounded by budgets.
- Secrets encrypted at rest with `HUI_MASTER_KEY` (`src/lib/crypto/secrets.ts`), last 4 characters shown at most.
- **Shopify reality (Dec 2026):** merchants can no longer create admin custom apps (since 2026-01-01). HUI needs its own app in the Shopify Dev Dashboard. Without an App Store listing it can only be installed by custom distribution (one store per install link). App Store review reportedly takes months. A distribution method cannot be changed after it is chosen, so the App Store will need a **second** app registration later. This work registers only the custom-distribution app for Snack Plushies; `connections` records which Shopify app issued each token so the second app can be added without migration pain. Shopify tokens from OAuth are stored encrypted; the app must handle uninstall and the mandatory GDPR webhooks.

## Approaches considered

- **A — one review queue, one connector per platform (chosen).** Change items are platform-neutral; a `Connector` interface (read current value, apply, rollback, publish article) has WordPress, Shopify and manual implementations. Approval, auto mode, stale check, undo and the UI are written once.
- **B — separate WordPress and Shopify tools.** Rejected: duplicates approval/undo/auto logic and gives customers two experiences.
- **C — a paid unified CMS-integration service.** Rejected: per-connected-site fees work against per-site profitability, and it adds a third party holding customer credentials.

## Design

### 1. Dashboard and navigation

- **Who sees what:** every signed-in user gets the dashboard with their sites, audit reports and scores. Daily checks, Rankings, the review queue, articles and connectors are **beta-only** (`HUI_BETA_EMAILS`) because they cost money to run; locked tabs say so plainly. `isSiteEntitled` becomes "daily enabled AND owner is beta (later: subscribed)".
- After sign-in, the owner lands on `/dashboard` (sign-in and verify callbacks redirect there; the header gets a "Dashboard" link when signed in).
- **Sites list:** one card per site: domain, latest score (or "No score today" with reason), daily-check status (on/off, last run, missed-run warning), pending review count, Search Console connected or not. "Add a site" takes a URL and creates the site row. For beta users the first audit runs on **HUI's key**, up to **100 pages**, without the one-free-audit-per-account limit (the per-domain limit and global daily spend cap still apply); later audits run on the customer's key. Non-beta users keep the existing free-audit path.
- **Site workspace** `/sites/[siteId]` with tabs (the existing readout page becomes **Overview**):
  - **Overview** — existing readout, score trend, GSC headline, top issues.
  - **Rankings** — see §2.
  - **Daily loop** — on/off, hour, timezone, next scheduled run, run history (date, status, full/incremental, duration, emails sent, link to readout), "Run now" (rate-limited to once per local day beyond the scheduled run).
  - **Review queue** — see §4.
  - **Articles** — see §6.
  - **Settings** — AI key and models (account level, linked), connection (WordPress / Shopify / manual) with status, Search Console, auto switches, article settings (language, publish as draft/published, category/blog, monthly cap).
- Owner-only everywhere (404 for non-owners, existing pattern). Session/DB reads inside Suspense (cacheComponents).

### 2. Rankings

- Source: `gsc_windows` (top queries per 28-day window, already stored daily) and `gsc_daily_totals`. No new Google calls.
- Table of queries: query, clicks, impressions, CTR, average position, change vs the previous window (position and clicks), and the page it ranks with when known.
- Filters: position bands (1–3, 4–10, 11–20, 21+), "opportunities" (positions 4–20 with impressions above a threshold), "lost" (from the existing analysis), search box.
- Honesty: positions are Google's averages and labelled so; a query missing from the window list is "not in top 1,000", never 0; without Search Console the tab says what connecting adds.
- Each query can be sent to the article topics list ("Write about this") or linked to an existing page's fix proposals.

### 3. AI keys and spend (BYOK)

As MVP spec §2–§3: Anthropic, Google, OpenAI natively plus a generic OpenAI-compatible endpoint; validated with a cheap call on save; encrypted; model per account plus an optional writer model; tested-models list with a warning for others. Per-run token budgets, estimate before manual runs, stop at budget, optional monthly cap, usage per run/step with estimated cost.
- **Re-audits:** an on-demand full audit on the customer's key (phase 2). The MVP spec's weekly automatic AI audit becomes a per-site switch, **off by default**, so nothing charges a customer's key unprompted. All AI work for beta users runs on their key; HUI's key is used only for the free audit.

### 4. Review queue (change items)

- **Change item:** site, connector target (platform object type + id + field, or "new article"), type, current value (read at proposal time), proposed value, reason (finding / query it addresses), source run, status `pending → approved | rejected → applied | failed | stale → rolled_back`, pre-change value, applied value, timestamps, who approved.
- **Types:** `seo_title`, `meta_description`, `image_alt`, `broken_link_fix`, `canonical`, `content_edit` (one replacement section, never a whole-page rewrite), `new_article`.
- **Where items come from:** the audit's action plan and the daily loop's new findings produce items for deterministic fixes; AI steps (on the customer's key, within budget) write proposed titles, metas, alt text and section rewrites. Items are deduplicated per target+type (a newer proposal supersedes a pending older one).
- **UI:** current vs proposed side by side, approve / edit-then-approve / reject, bulk approve per type, filters by type and status, undo on applied items.
- **Auto switches:** per site, per type, all off by default. An auto item still goes through the stale check and is reported in the daily readout and the queue history.
- **Apply:** a Trigger.dev task per item (retries for transient errors only). Before writing, re-read the live value through the connector; if it differs from the stored current value, mark **stale** and do not write. Store the pre-change value; **rollback** writes it back (with its own stale check against the applied value).
- **Manual connector:** apply = owner copies the value and clicks "Mark as done"; the next daily check verifies the live page and marks it applied or reopens it.

### 5. Connectors

Common interface (builder names it): `describe()` (platform, capabilities by change type), `read(target)`, `apply(target, value)`, `rollback(target, previous)`, `publishArticle(article, mode)`, `listTargets()` (map crawl URLs to platform objects). A change type a connector cannot do falls back to manual for that item.

**WordPress** (MVP spec §4, unchanged): site URL + Application Password; WP REST API for posts, pages, media (alt text), categories; the HUI companion plugin (open source, distributed as a zip and later on wordpress.org) for SEO title, meta description, canonical, noindex through Yoast / Rank Math / AIOSEO or its own fallback. Without the plugin, meta-type items are manual. Connect verifies credentials, capability, plugin presence, and does a test read.

**Shopify (on hold — later round):** a HUI app in the Shopify Dev Dashboard, OAuth install from the site's Settings tab (shop domain entered or detected from the crawl). Minimum scopes for: products, collections, pages, blogs/articles (read + write), and files/media alt text. Edits: product and collection SEO title / meta description and description sections; page and blog-article SEO fields and body sections; image alt text; publish blog articles (draft = unpublished, published). Tokens encrypted; handle `app/uninstalled` (mark disconnected), the mandatory GDPR webhooks, and API rate limits (cost-based throttling). Distribution: custom distribution install link for Snack Plushies only. The App Store app (embedded UI, Shopify-initiated install, Shopify Billing, listing and review) is a later, separate step that Edmond approves. Exact API objects and scopes are the builder's to confirm against current Shopify docs.

**URL → object mapping:** both connectors map crawled URLs to platform objects (WordPress by permalink/REST lookup; Shopify by handle per resource type) so findings on a URL become items on the right object; unmapped URLs fall back to manual.

### 5a. Expanded WordPress changes (Edmond, 2026-12-14)

Edmond asked for a connector "more like Novamira": more control over WordPress and more kinds of changes than titles and descriptions. Decision (approved): HUI gets a **broad set of typed changes**, each one a specific action the connector can read, apply, read back and undo, all going through the review queue and the stale check. HUI does **not** get open-ended control: no installing, updating or removing plugins or themes, no theme-file edits, no arbitrary PHP, no filesystem access, no WP-CLI. Why: HUI would hold credentials for many customer sites; an open-ended login turns one breach or one bad AI output into many broken sites, and open-ended changes cannot be reliably undone. Edmond keeps using Novamira directly for that kind of work on his own sites.

Change types added to §4 (existing six unchanged):

| Type | What it changes | Value (current / proposed) |
|---|---|---|
| `faq_section` | Adds or replaces a HUI-marked FAQ section at the end of a post/page | section HTML |
| `summary_block` | Adds or replaces a HUI-marked short summary / key facts block at the top | block HTML |
| `internal_link` | Links an exact phrase already in a post to another page on the site | the phrase / the phrase linked |
| `excerpt` | Post excerpt | text |
| `post_terms` | Categories and tags of a post (existing categories only; tags may be new) | JSON `{categories, tags}` |
| `slug_change` | A post/page URL slug, plus a 301 from the old URL | slug |
| `redirect` | A 301 from a broken or removed path to an existing page | destination URL |
| `noindex` | Page indexing | `index` / `noindex` |
| `schema_jsonld` | HUI-managed JSON-LD for a page (Article, FAQPage, Product, Organization, WebSite, BreadcrumbList, LocalBusiness) | JSON |
| `robots_txt` | The site's robots.txt (when WordPress serves it, i.e. no physical file) | full text |
| `llms_txt` | The site's /llms.txt | full text |
| `site_tagline` | WordPress tagline | text |
| `seo_template` | The SEO plugin's title template for posts or pages (Yoast, Rank Math) | template string |

- **Never automatic:** `noindex`, `slug_change`, `robots_txt` and `seo_template` always need approval; they have no auto switch.
- Site-wide types (`robots_txt`, `llms_txt`, `site_tagline`, `seo_template`) need a WordPress user that can manage options (Administrator); without it they are manual.
- Every type has a manual fallback (copy this value / follow these steps), so non-WordPress sites get the same proposals.
- The companion plugin grows accordingly (redirects, robots.txt, llms.txt, JSON-LD output, templates); it still makes no outbound requests and offers no endpoints beyond these typed ones.

### 6. Articles

As MVP spec §9: topics from content gaps, Rankings ("Write about this"), audit findings, accepted AI suggestions (15–25 after the first audit; only accepted ones enter the list) and owner-entered keywords. Pipeline brief → draft → self-review checklist → SEO pass, each a structured AI call on the writer model within budget. Output is a `new_article` change item; approved articles publish through the connector (WordPress post / Shopify blog article) as draft or published per site setting, or as copyable HTML/Markdown for manual sites. Articles tab: topics list, articles with status (drafting, in review, approved, published, failed), editor for drafts before approval, monthly cap per site (beta default 8, configurable by Edmond). Existing articles are improved through `content_edit` / meta items, not regenerated.

### 7. Daily loop integration

The Plan 3 daily loop keeps running on HUI's infra with no AI. New: it (a) creates deterministic change items from new findings (e.g. a broken internal link), (b) verifies manual items, (c) reports auto-applied items in the readout. AI-written proposals run as a separate, budgeted task on the customer's key, triggered after a run with new findings or on demand — never inside the no-AI daily run.

### 8. Data model additions (builder refines)

`ai_credentials`, `change_items`, `connections` (platform, status, encrypted secret, capabilities, last check) replacing per-platform tables, `site_settings` (auto switches, article settings), `topics`, `articles`, `run_steps` (token usage per step), plus `runs.type` values `apply`, `article`, `proposal`.

### 9. Delivery order (each ships and works alone)

1. **Dashboard:** sites list, site workspace tabs, Rankings, Daily-loop controls and history, empty Review queue and Articles tabs, Settings for loop + Search Console. No AI, no connectors.
2. **BYOK + review queue + WordPress connector** (incl. companion plugin) + manual connector + deterministic items + AI proposals.
3. **Article engine** (topics, pipeline, publish via WordPress/manual).
4. *(On hold)* **Shopify connector** (single-store app, OAuth, webhooks, edits, article publish), dogfooded on Snack Plushies — a later round.

Before phase 1 ships, the existing site rows for huiformula.com and Snack Plushies are checked and moved under Edmond's account if needed (operator script, logged).

Complex connector work (the WordPress connector and companion plugin; Shopify later) is implemented by the most capable model (Fable) subagents.

### 10. Success criteria

- Edmond signs in, lands on the dashboard, sees huiformula.com, coffeeinformer.com and Snack Plushies, their ranking terms, and controls their daily checks without the script.
- On coffeeinformer.com (WordPress, with Yoast first; Rank Math and AIOSEO checked on a staging copy or local WordPress) at least one fix of each supported type is proposed, approved, applied, verified live and rolled back. On huiformula.com (and Snack Plushies, while Shopify is on hold) the same is done in manual mode.
- coffeeinformer.com is a live site: connector testing uses one dedicated test post/page first, every change is rolled back after verification, and auto switches stay off during testing.
- One article is drafted on Edmond's key, approved, and published to WordPress **as a draft**, and delivered as copyable HTML for a manual site.
- No item is ever applied with auto off and no approval; stale edits are never overwritten (tested).
- Per-site loop cost stays near target; AI spend never exceeds the configured budget (tested).

## Left to the builder

Exact routes and component structure; table names and columns; Shopify API objects, scopes and webhook handling details (confirm against current docs); WordPress plugin internals; prompt wording and the tested-models list; opportunity thresholds in Rankings; rate limits on "Run now" and "Add a site".
