# HUI Plan 5 — Your AI key, Review queue, WordPress connector Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A beta owner saves their own AI key, connects a WordPress site (with the HUI companion plugin) or stays in manual mode, and works a Review queue tab where HUI's proposed changes — 19 typed, undoable change types covering page SEO fields, content (sections, FAQ, summary, internal links), structure (URLs, redirects, indexing, schema) and site-wide files and settings (robots.txt, llms.txt, tagline, title templates) — are approved, applied with a stale check, verified and undone, all from the site workspace tabs. No plugin/theme management, PHP or file access (spec §5a).

**Architecture:** Four new tables (`ai_credentials`, `connections`, `change_items`, `site_settings`). A `Connector` interface with `wordpress` and `manual` implementations; WordPress talks to the WP REST API plus a small open-source PHP plugin (`hui-connector`) for SEO fields. Proposals come from a new `propose-changes` Trigger task that runs after each succeeded daily run or audit (deterministic items always; AI items only on the owner's key, within budget). Applying and undoing run in a `change-item` Trigger task that re-reads the live value first. The UI is server-rendered tabs plus server actions, owner- and beta-checked like Plan 4.

**Tech Stack:** Next.js 16.5 App Router (cacheComponents), Drizzle + Postgres (PGlite in tests), Trigger.dev v4.9.7, AI SDK (`ai`, `@ai-sdk/*`, already installed), vitest, pnpm, Node 22; PHP 7.4+ / WordPress 6.0+ for the plugin; `@wordpress/env` (Docker) for plugin checks.

**Spec:** `docs/superpowers/specs/2026-12-13-hui-dashboard-queue-connectors-design.md` (§1 Settings, §3, §4, §5 WordPress + URL mapping, §5a expanded changes, §7, §8, §9 phase 2, §10), extending `docs/superpowers/specs/2026-12-11-mvp-design.md` (§2, §3, §4, §8). Read both. Articles (`new_article`) and Shopify are NOT in this plan.

## Global Constraints

- Read `node_modules/next/dist/docs/` before writing pages, layouts, server actions, forms (AGENTS.md). Session and DB reads inside `<Suspense>`; no `"use cache"` on user data.
- Owner-only and beta-only, as Plan 4: every page/action resolves the session user, owns the site (`getOwnedSite`) else `notFound()`, and `isBetaUser(user.email)` else the locked tab copy `This is part of the HUI beta. Ask hello@postearthholdings.com to join.`
- **Change types (exact strings):** `seo_title`, `meta_description`, `image_alt`, `broken_link_fix`, `canonical`, `content_edit` (Task 1), plus `faq_section`, `summary_block`, `internal_link`, `excerpt`, `post_terms`, `slug_change`, `redirect`, `noindex`, `schema_jsonld`, `robots_txt`, `llms_txt`, `site_tagline`, `seo_template` (Task 4). **Never automatic:** `noindex`, `slug_change`, `robots_txt`, `seo_template`.
- **No open-ended control:** the connector and plugin never install/update/remove plugins or themes, edit theme files, run PHP, touch the filesystem or run WP-CLI; only the typed endpoints in Tasks 5–6.
- **Statuses (exact strings):** `pending`, `approved`, `rejected`, `applied`, `failed`, `stale`, `rolled_back`.
- **Nothing goes live without approval while that type's auto switch is off. All auto switches default off.**
- Stale check before every write: re-read the live value through the connector; if it differs from the stored value (`current_value` for apply, `applied_value` for undo), write nothing and mark `stale` (apply) or keep `applied` with an error (undo).
- Store `pre_change_value` on every apply; undo writes it back.
- Secrets (AI keys, WordPress Application Passwords) encrypted with `encryptSecret` (`src/lib/crypto/secrets.ts`), shown only as `maskSecret` (last 4), never in client props, logs (log `err.name` only), errors or run rows. Errors stored for users pass through `sanitizeError` with the secret in the list.
- All requests to a customer's WordPress go through `safeFetch` / `safeDispatcher` (`src/lib/crawl/safe-fetch.ts`; no private addresses), with a 20 s timeout, `redirect: "manual"`, and only to the connected site URL.
- AI work runs only on the owner's key (`ai_credentials`), only through `runAiStep`, within the run's token budget and the optional monthly cap. HUI's free-tier key is never used for proposals.
- Data honesty: a value that could not be read is "Could not read", never an empty string shown as the current value. Costs are "estimated"; unknown model price says "Cost estimate unavailable", never $0.
- AI output is untrusted: plain-text fields are stripped of tags and newlines and length-checked; HTML types (`content_edit`, `faq_section`, `summary_block`) are reduced to the allowlist `p, h2, h3, ul, ol, li, strong, em, a[href]`, JSON-LD, robots.txt, llms.txt and slugs pass their Task 4 sanitizers, before storing and again before writing.
- coffeeinformer.com is live: connector tests use one dedicated test post first; every change is rolled back after verification; auto switches stay off.
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Deploy order: migration → worker → web.

## Review Focus

1. The owner edits a post in WordPress after HUI proposed a change, then approves → item becomes `stale`, nothing written. Same for undo after a later edit. (Task 9 test)
2. A rejected proposal is re-proposed on the next run, or the same target gets two pending items → never: one pending item per site+target+type (newer supersedes), and a rejected identical proposal is not re-created. (Task 10 test)
3. AI returns script tags, `onclick` attributes or a 400-character "title" → stored values are clean and within limits, or the item is not created. (Task 11 test)
4. The WordPress site URL entered points at another host, a private IP, or redirects elsewhere → connect refused with clear copy, no request to the private address. (Task 7 test)
5. A transient WordPress 502 during apply → retried; a 401/403 (password revoked) → `failed` with a plain message and the connection marked `error`, no retry loop. (Task 9 test)

---

### Task 1: Schema and migration

**Files:**
- Modify: `src/lib/db/schema.ts`
- Create: `drizzle/0010_queue_connectors.sql` (via `pnpm db:generate --name queue_connectors`), `src/lib/queue/types.ts`
- Test: `tests/lib/db/queue-schema.test.ts`

**Interfaces:**
- Produces (`src/lib/queue/types.ts`): `CHANGE_TYPES` (the six strings, in Global Constraints order), `type ChangeType`; `CHANGE_STATUSES`, `type ChangeStatus`; `interface ChangeTarget { url: string; objectType: "post" | "page" | null; objectId: number | null; imageSrc?: string; linkHref?: string; sectionHeading?: string }`; `targetKey(t: ChangeTarget): string` = `${objectType ?? "url"}:${objectId ?? url}` plus `|img:${imageSrc}` / `|link:${linkHref}` / `|sec:${sectionHeading}` when present.
- Produces (schema):
  - `aiCredentials` (`ai_credentials`): `id`, `accountId` text unique, `provider` text (`ProviderId`), `model` text, `writerModel` text null, `baseUrl` text null, `keyEnc` text, `keyLast4` text, `monthlyTokenCap` integer null, `validatedAt` timestamptz, `createdAt`, `updatedAt`.
  - `connections`: `id`, `siteId` unique FK, `platform` text (`"wordpress"`), `status` (`"active" | "error" | "disconnected"`), `wpUrl` text, `wpUser` text, `secretEnc` text, `pluginVersion` text null, `seoPlugin` text null (`"yoast" | "rankmath" | "aioseo" | "none"`), `capabilities` jsonb `ChangeType[]`, `lastCheckedAt`, `lastError` text null, `createdAt`. No row = manual mode.
  - `changeItems` (`change_items`): `id`, `siteId` FK, `type`, `target` jsonb `ChangeTarget`, `targetKey` text, `currentValue` text null, `proposedValue` text, `reason` text, `findingCode` text null, `sourceRunId` uuid null FK runs, `status` default `pending`, `mode` text (`"wordpress" | "manual"`), `auto` boolean default false, `preChangeValue` text null, `appliedValue` text null, `error` text null, `approvedBy` text null, `approvedAt`, `markedDoneAt`, `appliedAt`, `rolledBackAt` (all timestamptz null), `createdAt`, `updatedAt`. Partial unique index `change_items_pending_uq` on (`site_id`, `target_key`, `type`) where `status = 'pending'`; index on (`site_id`, `status`).
  - `siteSettings` (`site_settings`): `siteId` PK FK, `autoTypes` jsonb `ChangeType[]` default `[]`, `updatedAt`.
  - `RunType` gains `"proposal"`.

- [ ] **Step 1: Write failing test** on PGlite (`createTestDb`): inserting two `pending` items with the same site/targetKey/type throws; a `pending` and a `rejected` with the same key both insert; `targetKey` returns `post:12|img:/a.jpg` for `{objectType:"post",objectId:12,imageSrc:"/a.jpg"}` and `url:https://x.com/a` for an unmapped target.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/db/queue-schema.test.ts` — FAIL.
- [ ] **Step 3: Implement** schema, generate migration (additive only), types module.
- [ ] **Step 4: Run** the test plus `pnpm typecheck` — PASS. Commit.

### Task 2: Your AI key — credentials, prices, monthly usage

**Files:**
- Create: `src/lib/ai/credentials.ts`, `src/lib/ai/prices.ts`
- Modify: `src/lib/ai/tested-models.ts`
- Test: `tests/lib/ai/credentials.test.ts`, `tests/lib/ai/prices.test.ts`

**Interfaces:**
- Consumes: `validateCredential`, `getModel`, `ProviderConfig` (`src/lib/ai/providers.ts`); `encryptSecret`, `decryptSecret`, `maskSecret`.
- Produces:
  - `saveCredential(db, accountId, input: { provider; model; writerModel?; baseUrl?; apiKey?: string; monthlyTokenCap?: number | null }, validate = validateCredential): Promise<{ ok: true } | { ok: false; error: string }>` — validates with a cheap call before storing; an omitted `apiKey` keeps the stored key (re-validated with the new provider/model); `openai_compatible` requires an `https://` `baseUrl`.
  - `deleteCredential(db, accountId): Promise<void>`.
  - `getCredentialSummary(db, accountId): Promise<{ provider; model; writerModel; baseUrl; keyMask: string; monthlyTokenCap; tested: boolean; writerTested: boolean } | null>` (no key material).
  - `loadProviderConfig(db, accountId, purpose: "default" | "writer"): Promise<ProviderConfig | null>` (writer falls back to `model`).
  - `monthlyTokensUsed(db, accountId, now: Date): Promise<number>` — sum of `runs.tokens_used` for the account's sites, `mode = 'paid'`, created in the current UTC month.
  - `estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number | null` (`null` = unknown model).
  - `TESTED_MODELS`: exactly `{ provider: "openai_compatible", model: "google/gemini-2.5-flash-lite", label: "Gemini 2.5 Flash-Lite (via OpenRouter)" }` — the model HUI's free audit already runs on. Others show the untested warning until Edmond tests them.
- Price table: per-million-token USD prices for the tested model and the providers' current mainstream models the implementer can confirm from the providers' public pricing pages; each entry carries the date checked in a comment. Unknown → `null`.

- [ ] **Step 1: Write failing tests**: save with a failing validator stores nothing and returns the validator's sanitized error (the key never appears in it); save success stores `keyEnc` ≠ key and `keyLast4` = last 4; summary has no `apiKey`/`keyEnc` field; omitted key on update keeps the old one; `openai_compatible` with `http://` base URL is refused; `monthlyTokensUsed` counts only this account's `paid` runs this month; `estimateCostUsd("unknown-model", 1000, 1000)` is `null`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS. Commit.

### Task 3: Account AI settings page

**Files:**
- Create: `src/app/account/ai/page.tsx`, `src/app/account/ai/actions.ts`, `src/components/account/ai-key-form.tsx`
- Modify: `src/components/dashboard/dashboard-content.tsx` (link "Your AI key")
- Test: `tests/app/ai-key-actions.test.ts`, `tests/components/ai-key-form.test.tsx`

**Interfaces:**
- Consumes: Task 2.
- Produces: route `/account/ai`; actions `saveAiKey(formData)`, `removeAiKey()`. Beta-only (non-beta sees the locked copy); signed-out → `/sign-in?next=/account/ai`.

- [ ] **Step 1: Write failing tests**: action rejects non-beta and signed-out; invalid provider → `?ai=invalid`, nothing saved; validator failure → `?ai=failed` with the sanitized message shown; success → `?ai=saved`. Form renders provider select (Anthropic, Google, OpenAI, OpenAI-compatible), model, optional writer model, base URL (only for OpenAI-compatible), key field (`type="password"`, `autoComplete="off"`, placeholder-free label "API key"), optional monthly token cap; shows `keyMask` when a key exists and "Leave blank to keep your current key"; shows "This model hasn't been tested with HUI. Results may be less reliable." for untested models; shows this month's tokens and estimated cost (or "Cost estimate unavailable"), and the last 10 runs on the key (date, site, type, tokens, estimated cost).
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** (server form; the key is never sent back to the client). **Step 4: Run** — PASS. Commit.

### Task 4: Connector interface, manual connector, content transforms, expanded change types

**Files:**
- Modify: `src/lib/queue/types.ts`
- Create: `src/lib/connectors/types.ts`, `src/lib/connectors/manual.ts`, `src/lib/connectors/html-fields.ts`, `src/lib/connectors/content.ts`, `src/lib/connectors/sanitize.ts`, `src/lib/connectors/values.ts`
- Test: `tests/lib/queue/types.test.ts`, `tests/lib/connectors/html-fields.test.ts`, `tests/lib/connectors/content.test.ts`, `tests/lib/connectors/sanitize.test.ts`, `tests/lib/connectors/values.test.ts`, `tests/lib/connectors/manual.test.ts`

**Interfaces:**
- Produces (`src/lib/queue/types.ts`, extending Task 1):
  - `CHANGE_TYPES` becomes the 19 types: the six from Task 1, then `faq_section`, `summary_block`, `internal_link`, `excerpt`, `post_terms`, `slug_change`, `redirect`, `noindex`, `schema_jsonld`, `robots_txt`, `llms_txt`, `site_tagline`, `seo_template`.
  - `NEVER_AUTO: ChangeType[]` = `noindex`, `slug_change`, `robots_txt`, `seo_template`. `SITE_WIDE: ChangeType[]` = `robots_txt`, `llms_txt`, `site_tagline`, `seo_template`.
  - `ChangeTarget.objectType` widens to `"post" | "page" | "site" | null`; new optional selectors `anchorText`, `linkTo`, `fromPath`, `templateKey` (`"post" | "page"`). `targetKey` adds `|anchor:${anchorText}>${linkTo}`, `|from:${fromPath}`, `|tpl:${templateKey}`; site-wide targets key as `site:${type}` (+ selector).
- Produces (connectors):
  - `interface Connector { platform: "wordpress" | "manual"; supports(type: ChangeType, target?: ChangeTarget): boolean; resolve(url: string): Promise<ChangeTarget>; read(type, target): Promise<ReadResult>; write?(type, target, value: string): Promise<void> }`, `type ReadResult = { ok: true; value: string | null } | { ok: false; reason: string; transient: boolean }`, `class ConnectorError extends Error { transient: boolean; authFailed: boolean }`.
  - Values (`values.ts`): `normalizeValue(type, raw): string | null` — the one place values are canonicalised for comparison (trim; `post_terms` JSON with sorted, lower-cased names; `schema_jsonld` re-stringified with sorted keys; `robots_txt`/`llms_txt` line endings `\n`, trailing whitespace stripped; `noindex` → `index`|`noindex`). The stale check compares `normalizeValue` outputs.
  - `readFieldFromHtml(type, target, html, extra?: { robotsTxt?: string | null; llmsTxt?: string | null }): string | null` for every type that is visible on the live page or site: `seo_title`, `meta_description`, `canonical`, `image_alt`, `broken_link_fix`, `content_edit`, `faq_section` and `summary_block` (the HUI-marked block or null), `internal_link` (the phrase linked to `linkTo` → proposed form; unlinked → current form; neither → not-ok), `noindex` (robots meta), `schema_jsonld` (the HUI-marked `<script type="application/ld+json" data-hui="1">`), `robots_txt`/`llms_txt` (from `extra`). `excerpt`, `post_terms`, `slug_change`, `redirect`, `site_tagline`, `seo_template` are not readable from HTML: manual verification for them is the owner's "Mark as done" (the connector says so; no automatic check).
  - Content transforms on raw post HTML, used by WordPress: `setImageAlt`, `unwrapLink`, `getSection`, `replaceSection`, `getImageAlt`, `getLink`, `getMarkedBlock(html, marker: "faq" | "summary")`, `setMarkedBlock(html, marker, newHtml | null)` (FAQ appended at the end, summary inserted before the first heading or paragraph; wrapped in `<!-- hui:faq -->…<!-- /hui:faq -->` / `<!-- hui:summary -->…<!-- /hui:summary -->`; `null` removes the block), `linkPhrase(html, phrase, href)` / `unlinkPhrase(html, phrase, href)` (only when the phrase occurs exactly once in text outside existing links, headings and the HUI blocks). Each returns `null` when the target is not found exactly once. **Ruling P2:** locate with source offsets and splice the original string; never re-serialize the document; Gutenberg block comments outside the changed span stay byte-identical; inserted paragraphs/lists are wrapped in `<!-- wp:paragraph -->` / `<!-- wp:list -->` when the source uses block comments.
  - Sanitizers: `sanitizePlainText(s, maxLen)`, `sanitizeSectionHtml(html)` (allowlist `p, h2, h3, ul, ol, li, strong, em, a[href]`; `a[href]` only `http(s)` or `/` paths), `sanitizeSlug(s)` (lowercase a–z0–9 and hyphens, 3–75 chars), `sanitizeJsonLd(s): string | null` (must parse; `@context` `https://schema.org`; `@type` in Article, BlogPosting, FAQPage, Product, Organization, WebSite, BreadcrumbList, LocalBusiness; no string containing `<`), `sanitizeRobotsTxt(s)` (only `User-agent`, `Allow`, `Disallow`, `Sitemap`, `Crawl-delay`, comments, blank lines; ≤ 5,000 chars), `sanitizeLlmsTxt(s)` (Markdown text, no HTML tags, ≤ 20,000 chars).
  - `manualConnector(fetchPage: (url: string) => Promise<string | null>): Connector` — supports every type; `resolve` → `{ url, objectType: null, objectId: null }` (site-wide types use `objectType: "site"`); `read` via `readFieldFromHtml` (fetching `/robots.txt` and `/llms.txt` for those types).

- [ ] **Step 1: Write failing tests** for every function above, including: two identical `<img>` srcs → `setImageAlt` null; block-comment content byte-identical outside the change after `unwrapLink` and `setMarkedBlock`; `linkPhrase` refuses a phrase that appears twice or is already inside a link; `setMarkedBlock(html, "faq", null)` restores the original exactly; `sanitizeSectionHtml('<p onclick="x">Hi<script>a</script></p><img src=x>')` → `<p>Hi</p>`; `sanitizeJsonLd` rejects `{"@type":"Recipe"}` and a `</script>` string; `sanitizeRobotsTxt` drops an `<html>` line; `normalizeValue("post_terms", …)` is order-insensitive.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** (cheerio is already a dependency; use its source-location info or a small tokenizer for offsets). **Step 4: Run** — PASS. Commit.

### Task 5: Companion plugin — page-level endpoints (model: most capable)

**Files:**
- Create: `wordpress-plugin/hui-connector/hui-connector.php` (bootstrap), `wordpress-plugin/hui-connector/includes/class-hui-meta.php`, `wordpress-plugin/hui-connector/includes/class-hui-seo-adapters.php`, `wordpress-plugin/hui-connector/readme.txt`, `wordpress-plugin/hui-connector/LICENSE` (GPL-2.0-or-later), `wordpress-plugin/.wp-env.json`, `wordpress-plugin/test/smoke.sh`, `scripts/build-wp-plugin.sh` (zips to `public/downloads/hui-connector.zip`)
- Test: `wordpress-plugin/test/smoke.sh` against `npx @wordpress/env` with Yoast, then Rank Math, then AIOSEO, then none

**Interfaces:**
- REST namespace `hui/v1`, auth = WordPress Application Password via core Basic auth. Plugin version `1.0.0`.
  - `GET /hui/v1/status` (requires `edit_posts`) → `{ plugin: "hui-connector", version, wp, seo: "yoast"|"rankmath"|"aioseo"|"none", canManageOptions: bool, physicalRobotsTxt: bool, physicalLlmsTxt: bool }`.
  - `GET /hui/v1/meta/<id>` (requires `edit_post` on id; posts and pages) → `{ id, seo_title, meta_description, canonical, noindex, jsonld }` — stored values from the active SEO plugin, `null` when unset (no template rendering); `jsonld` = the HUI-managed JSON-LD string or null.
  - `POST /hui/v1/meta/<id>` with any subset of those fields (`canonical` http(s) or empty to clear; `noindex` bool; `jsonld` a JSON string ≤ 20 KB that parses, or empty to clear) → writes through (Yoast `_yoast_wpseo_title`, `_yoast_wpseo_metadesc`, `_yoast_wpseo_canonical`, `_yoast_wpseo_meta-robots-noindex`; Rank Math `rank_math_title`, `rank_math_description`, `rank_math_canonical_url`, `rank_math_robots`; AIOSEO via its `aioseo_posts` model API; none → `_hui_seo_title`, `_hui_meta_description`, `_hui_canonical`, `_hui_noindex`), `jsonld` always in `_hui_jsonld`, printed in `wp_head` as `<script type="application/ld+json" data-hui="1">` with `wp_json_encode` of the decoded value; returns the values read back.
  - Fallback output (`seo: "none"`): `pre_get_document_title`, meta description, canonical and robots tags in `wp_head`.
- Sanitization with `sanitize_text_field` / `esc_url_raw`; no outbound requests; no options page; uninstall removes only `_hui_*` meta and `hui_*` options.
- `smoke.sh`: per SEO mode, create a post, write all fields, read back, fetch the post's HTML and check title, description, canonical, robots and the JSON-LD script; print `PASS <mode>`.

- [ ] **Step 1: Write** `smoke.sh` and `.wp-env.json`. **Step 2: Run** `docker run --rm -v "$PWD/wordpress-plugin":/p php:8.2-cli php -l` on each PHP file and the smoke script — FAIL. **Step 3: Implement.** **Step 4: Run** lint + `bash wordpress-plugin/test/smoke.sh` → `PASS yoast`, `PASS rankmath`, `PASS aioseo`, `PASS none`. Docker not running → BLOCKED with lint output; never skip. Commit (zip built in Task 6).

### Task 6: Companion plugin — site-level endpoints (model: most capable)

**Files:**
- Create: `wordpress-plugin/hui-connector/includes/class-hui-redirects.php`, `class-hui-site-files.php`, `class-hui-templates.php`
- Modify: `hui-connector.php`, `readme.txt`, `wordpress-plugin/test/smoke.sh`
- Test: `wordpress-plugin/test/smoke.sh` (site-level section)

**Interfaces:**
- `GET/POST/DELETE /hui/v1/redirects` (requires `edit_others_posts`): list `{ from, to, created }[]`; POST `{ from: "/path", to: "https://same-host/…" }` (same host only, `from` a path, no loops, max 500 entries) upserts; DELETE `{ from }`. Stored in option `hui_redirects`; served with a 301 on `template_redirect` only when WordPress would 404.
- `GET/POST /hui/v1/robots` (requires `manage_options`): `{ text, physical }`; POST stores `hui_robots_txt` and serves it through the `robots_txt` filter; refuses when a physical `robots.txt` exists (`physical: true`). Empty text = WordPress default again.
- `GET/POST /hui/v1/llms` (requires `manage_options`): serves `/llms.txt` as `text/plain; charset=utf-8` from option `hui_llms_txt` via `parse_request`; refuses when a physical file exists; empty removes it.
- `GET/POST /hui/v1/templates` (requires `manage_options`): `{ post, page }` title templates for Yoast (`wpseo_titles` `title-post` / `title-page`) and Rank Math (`rank-math-options-titles` `pt_post_title` / `pt_page_title`); `{ supported: false }` for AIOSEO and none.
- Plugin version becomes `1.1.0`; `status` reports it. `scripts/build-wp-plugin.sh` builds the zip; commit `public/downloads/hui-connector.zip`.

- [ ] **Step 1: Extend** `smoke.sh`: redirect served 301 and removed; robots text served then reset; physical robots file → refused; llms.txt served and removed; templates read/write for Yoast and Rank Math; an Editor user gets 403 on robots/llms/templates. **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** lint + smoke — all PASS. Build zip. Commit.

### Task 7: WordPress connector — connect flow and page-level types (model: most capable)

**Files:**
- Create: `src/lib/connectors/wordpress.ts`, `src/lib/connectors/wp-client.ts`, `src/lib/connectors/connections.ts`, `src/lib/connectors/registry.ts`
- Test: `tests/lib/connectors/wordpress.test.ts`, `tests/lib/connectors/connections.test.ts` (fake WordPress via injected `FetchLike`)

**Interfaces:**
- Consumes: Task 4, Task 1 `connections`, `safeFetch`.
- Produces:
  - `wpClient(conn, fetch = safeFetch)` — Basic auth, 20 s timeout, `redirect: "manual"`, only `conn.wpUrl` host; 5xx/429/network/timeout → `ConnectorError{transient:true}`; 401/403 → `authFailed:true`; 3xx → refused `WordPress redirected; check the site address.`
  - `wordpressConnector(conn: { wpUrl; wpUser; password; seoPlugin; pluginVersion; canManageOptions; capabilities }, fetch?): Connector`.
    - `resolve(url)`: same host required; front page → `GET /wp-json/wp/v2/settings` `page_on_front`; else slug lookup in `posts` then `pages` (`context=edit`, `_fields=id,link,type,slug`) and accept only an exact `link` match (trailing-slash-insensitive). Unmatched → `objectType: null`.
    - Page-level types: `seo_title`, `meta_description`, `canonical`, `noindex`, `schema_jsonld` via `/hui/v1/meta/<id>` (plugin required; else `supports` false); `image_alt`, `broken_link_fix`, `content_edit`, `faq_section`, `summary_block`, `internal_link` via `content.raw` and Task 4 transforms; `excerpt` via `excerpt.raw`; `post_terms` via `categories`/`tags` ids ↔ names (existing categories only; new tags created on write; read returns names); `slug_change` via `slug` plus a redirect old path → new URL through `/hui/v1/redirects` (undo restores the slug and deletes that redirect; plugin required).
    - Every content `write` re-reads `content.raw` in the same call and applies the transform to that fresh copy.
  - `connectWordPress(db, siteId, input: { wpUrl; wpUser; appPassword }, fetch?)` — normalize to `https://host`; host must equal the site's domain or its `www.` twin; `GET /wp-json/wp/v2/users/me?context=edit` (needs `edit_posts`, `edit_pages`, `edit_others_posts`); `GET /hui/v1/status` (absent = plugin missing); a test read of one post; stores encrypted password, `pluginVersion`, `seoPlugin`, and `capabilities` = the `ChangeType[]` this connection can apply.
  - `disconnectWordPress`, `getConnectionSummary` (no secret), `markConnectionError`, `connectorForSite(db, siteId): Promise<Connector>` (active WordPress → `wordpressConnector`; else `manualConnector`).
- Error copy (exact): wrong host → `That address isn't this site. Use the WordPress address for <domain>.`; auth → `WordPress didn't accept that username and application password.`; capability → `That WordPress user can't edit posts and pages. Use an Administrator or Editor account.`; plugin missing (connects) → `Connected. Install the HUI Connector plugin to let HUI change SEO titles, descriptions, canonicals, schema and redirects.`

- [ ] **Step 1: Write failing tests**: resolve (exact link, slug collision → unmapped, front page); read/write for each page-level type; slug change writes the redirect and undo removes it; concurrent edit between read and write preserved; 502 → transient; 401 → authFailed; private-IP `wpUrl` → refused with no request to it; other host → wrong-host copy; the password never appears in returned errors or `lastError`. **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS. Commit.

### Task 8: WordPress connector — site-level types

**Files:**
- Modify: `src/lib/connectors/wordpress.ts`, `src/lib/connectors/connections.ts`
- Test: `tests/lib/connectors/wordpress-site.test.ts`

**Interfaces:**
- `redirect` (target `fromPath`) via `/hui/v1/redirects` (current = existing destination or null; writing null deletes); `robots_txt`, `llms_txt` via `/hui/v1/robots|llms` (unsupported when `physical`); `seo_template` via `/hui/v1/templates` (Yoast and Rank Math only); `site_tagline` via `/wp/v2/settings` `description`. Site-wide types require `canManageOptions`; `capabilities` recomputed on connect and on each `status` refresh (`refreshConnection(db, siteId)`, called before a proposal run).
- Plugin older than `1.1.0` → site-level types unsupported (manual), with the Settings note `Update the HUI Connector plugin to let HUI change robots.txt, llms.txt, redirects and title templates.`

- [ ] **Step 1: Write failing tests** for each type's read/write/undo, Editor user (no manage_options) → site-wide types unsupported, physical robots.txt → unsupported, plugin 1.0.0 → unsupported. **Step 2–4:** FAIL → implement → PASS. Commit.

### Task 9: Change items — state machine, apply and undo task, queue actions

**Files:**
- Create: `src/lib/queue/items.ts`, `src/lib/queue/apply.ts`, `src/trigger/change-item.ts`, `src/lib/queue/enqueue.ts`, `src/app/sites/[siteId]/queue/actions.ts`
- Test: `tests/lib/queue/items.test.ts`, `tests/lib/queue/apply.test.ts`, `tests/app/queue-actions.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 4, 7, 8.
- Produces:
  - `upsertProposal(db, draft: { siteId; type; target; currentValue: string | null; proposedValue; reason; findingCode?; sourceRunId?; mode }): Promise<{ id } | { skipped: "same_as_current" | "rejected_before" | "in_flight" }>` — compares with `normalizeValue`; skip when proposed = current; skip when a `rejected` item has the same targetKey+type+proposed value; skip when an `approved` item exists for the targetKey+type; else insert or update the existing `pending` row (supersede).
  - `approveItem(db, itemId, userId, editedValue?)`, `rejectItem`, `bulkApprove(db, siteId, type, userId): Promise<number>`, `markDone(db, itemId, userId)` (manual: `approved` + `markedDoneAt`; for types not readable from HTML it goes straight to `applied`), `refreshItem` (stale/failed → re-read current → `pending`), `requestUndo`; illegal transitions return `false`. `editedValue` passes the type's Task 4 sanitizer.
  - `applyItem(db, itemId, connector, now)` — claim `update … where status='approved' and mode='wordpress' and applied_at is null`; read → `normalizeValue` compare with `currentValue` → `stale` | write → read back → `applied` with `preChangeValue`/`appliedValue` | `failed` (sanitized). Transient `ConnectorError` re-thrown; `authFailed` → `failed` + `markConnectionError`.
  - `undoItem(db, itemId, connector, now)` — read must equal `appliedValue` else stays `applied` with error `Changed since HUI applied it; not undone.`; write `preChangeValue` → `rolled_back`.
  - Task `change-item` (payload `{ itemId; action: "apply" | "undo" }`, queue `change-item`, `concurrencyKey` siteId, limit 1, `retry.maxAttempts` 3, non-transient errors abort). `enqueueChangeItem(itemId, action)` idempotency key `change:{itemId}:{action}:{updatedAt ms}`.
  - Server actions (owner + beta + item belongs to site): `approve(siteId, itemId, editedValue?)`, `reject`, `bulkApproveType(siteId, type)`, `markItemDone`, `refresh`, `undo`; WordPress approvals enqueue apply; redirect to `/sites/{id}/queue?{filters}&q=<result>`.

- [ ] **Step 1: Write failing tests**: Review Focus 1; approve twice applies once; reject→approve illegal; bulk approve scoped to site+type+pending; supersede keeps one pending row; Review Focus 5; slug_change undo restores slug and removes redirect; another account's item → 404. **Step 2–4:** FAIL → implement → PASS. Commit.

### Task 10: Proposals — orchestration, deterministic items, auto mode, manual verification

**Files:**
- Create: `src/lib/queue/from-findings.ts`, `src/lib/queue/propose.ts`, `src/trigger/propose-changes.ts`
- Modify: `src/trigger/daily-run.ts`, `src/trigger/audit.ts`, `src/lib/daily/readout-types.ts`, `src/lib/daily/pipeline.ts`, `src/components/site/readout.tsx`
- Test: `tests/lib/queue/from-findings.test.ts`, `tests/lib/queue/propose.test.ts`

**Interfaces:**
- `deterministicDrafts(findings, snapshots, site)` (no AI):
  - `BROKEN_INTERNAL_LINK` → `broken_link_fix` per broken href (proposed = anchor text; reason `Links to <href>, which returns <status>.`).
  - `MISSING_CANONICAL` → `canonical` = the page's own final URL (reason `Tells Google this is the main version of the page.`).
  - `NOINDEX_HOME` → `noindex` = `index` on the home page (reason `Your home page is hidden from Google.`). `NOINDEX_PAGE` makes no item.
  - `AI_CRAWLERS_BLOCKED` → `robots_txt` = current text minus the `Disallow: /` groups for GPTBot, ClaudeBot, PerplexityBot, Google-Extended, CCBot; `NO_ROBOTS` → `User-agent: *\nAllow: /\n` plus `Sitemap:` when a sitemap is known. `ROBOTS_BLOCKS_ALL` makes no item.
  - `NO_LLMS_TXT` → `llms_txt` built from the crawl: `# <site name>`, `> <home meta description>`, then `## Pages` with up to 50 `- [title](url): meta description` lines (2xx, indexable pages).
  - `seo_template`: when ≥ 5 `TITLE_LENGTH` findings on posts (or pages) share one trailing ` <sep> <site name>` suffix and the connector supports templates → the current template without the site-name part.
- `proposeChanges(db, { siteId, sourceRunId, proposalRunId }, deps: { connector; ai?: AiProposer })` — refreshes the WordPress connection (Task 8), loads the source run's findings and snapshots, resolves targets and reads `currentValue` through the connector (never from the crawl), sets `mode` = `wordpress` only when the connector supports the type for that target, else `manual`; upserts deterministic drafts; then calls `deps.ai` (Task 11) when given; auto: type in `site_settings.autoTypes`, not in `NEVER_AUTO`, mode `wordpress` → approve `auto=true` + enqueue apply; verifies manual items (`approved` + `markedDoneAt`, readable types): live = proposed → `applied`, else back to `pending` with `Not found on the live page yet.`
- Task `propose-changes` (payload `{ siteId; sourceRunId }`; `runs` row `type: "proposal"`, `mode: "paid"`, `tokenBudget: 120_000`; idempotency key `propose:{sourceRunId}`; `maxDuration` 900). Enqueued after a succeeded daily run and a succeeded `beta`/`paid` audit when `isAccountBeta`; enqueue failures logged by name only, never fail the source run.
- `DailyReadout.autoApplied?: { id; type; url }[]` (auto items applied since the previous readout); Overview shows "Applied automatically" only when non-empty.

- [ ] **Step 1: Write failing tests**: each deterministic rule (and the no-item cases); Review Focus 2; mode falls back to manual when unsupported; `currentValue` from `connector.read`; auto off → `pending`; auto on → approved + enqueue; `noindex` with auto "on" in settings still `pending`; manual verification both outcomes. **Step 2–4:** FAIL → implement → PASS (plus `tests/lib/daily`). Commit.

### Task 11: AI proposals on the owner's key

**Files:**
- Create: `src/lib/queue/ai-proposals.ts`, `src/lib/queue/ai-prompts.ts`
- Modify: `src/lib/queue/propose.ts` (wire `AiProposer`), `src/trigger/propose-changes.ts`
- Test: `tests/lib/queue/ai-proposals.test.ts`

**Interfaces:**
- `createAiProposer(db, { accountId; runId; budget: TokenBudget; model; writerModel; generate? }): AiProposer` with `propose(ctx): Promise<{ drafts: Draft[]; outcome: "ran" | "no_key" | "over_cap" | "nothing_to_do" | "budget_hit" }>`; `estimateProposalTokens(ctx): number` (Ruling P4, used by the Review queue). Runs only when the account has a key and `monthlyTokensUsed + estimate ≤ monthlyTokenCap` (when set). All calls through `runAiStep`; every value through its Task 4 sanitizer, dropped on failure.
- Sources and caps per run (default model unless noted):
  - **Page fixes** — one call per page, ≤ 10 pages, `maxOutputTokens` 700, schema `{ seoTitle?: 30–60 chars, metaDescription?: 70–160, alts?: { src; alt ≤ 125 }[], excerpt?: ≤ 300 }` for pages with `MISSING_TITLE`/`TITLE_LENGTH`/`DUPLICATE_TITLE`, `MISSING_META_DESC`/`META_DESC_LENGTH`/`DUPLICATE_META_DESC`, `MISSING_ALT` (≤ 10 images); `excerpt` only for posts whose excerpt reads empty.
  - **Section rewrite** (`content_edit`, writer model) — `THIN_CONTENT`, ≤ 2 pages, `{ heading; html }`, `maxOutputTokens` 1,500.
  - **FAQ and summary** (`faq_section`, `summary_block`, writer model) — pages with Search Console queries at average position 4–20 and ≥ 50 impressions in the current window, ≤ 2 pages; FAQ 3–6 questions answered only from the page's own facts; summary ≤ 80 words. `maxOutputTokens` 1,200.
  - **Internal links** — pages with ≤ 1 inbound internal link in the crawl; ≤ 5 links per run; the model gets candidate source pages' text and must return `{ sourceUrl; phrase; targetUrl }` where `phrase` occurs exactly once in the source text (checked; dropped otherwise).
  - **Schema** (`schema_jsonld`) — `NO_STRUCTURED_DATA` / `INVALID_JSON_LD`, ≤ 5 pages, only facts on the page, no ratings or prices that aren't on the page; skipped when the page already has that `@type` from another source.
  - **Redirects** — `BROKEN_PAGE` paths that other pages link to, ≤ 5; the model picks the closest existing 2xx URL from the crawl list or `none` (no item).
  - **Slugs** (`slug_change`) — post/page slugs > 75 chars or numeric-only, ≤ 3, `sanitizeSlug`.
  - **Terms** (`post_terms`) — posts whose only category is the default category, ≤ 5; categories only from the site's existing list.
  - **Tagline** (`site_tagline`) — when the tagline is WordPress's default `Just another WordPress site` or empty; ≤ 70 chars.
- Prompts give the page URL, current values, headings, text sample (`clipToTokens`), and the business type from the last audit, with the rule `Use only facts present on the page. No claims, prices, statistics or keyword stuffing.`

- [ ] **Step 1: Write failing tests**: Review Focus 3 (script/onclick/over-length dropped, others kept); `internal_link` with a phrase that appears twice → dropped; schema with a `Recipe` type → dropped; no key → zero AI calls, `no_key`; cap reached → `over_cap`; budget stops mid-run → `budget_hit`, earlier drafts kept; caps per type respected. **Step 2–4:** FAIL → implement → PASS. Commit.

### Task 12: Review queue tab

**Files:**
- Modify: `src/app/sites/[siteId]/queue/page.tsx`, `src/app/sites/[siteId]/queue/actions.ts` (`proposeNow`, Ruling P3), `src/components/dashboard/site-card.tsx`, `src/lib/dashboard/sites.ts`
- Create: `src/lib/dashboard/queue.ts`, `src/components/site/queue-content.tsx`, `src/components/site/queue-item.tsx`, `src/components/site/propose-button.tsx`
- Test: `tests/lib/dashboard/queue.test.ts`, `tests/components/queue-item.test.tsx`, `tests/app/queue-page.test.tsx`

**Interfaces:**
- `buildQueueView(db, siteId, filters: { type?; status? })` (counts per status and type, newest first, 50 per page); `proposeNow(siteId)` enqueues `propose-changes` on the latest succeeded daily or audit run, once per hour per site, after showing `About N tokens on your key (estimated $X)` from `estimateProposalTokens`.
- Type labels: `SEO title`, `Meta description`, `Image alt text`, `Broken link`, `Canonical URL`, `Section rewrite`, `FAQ section`, `Summary block`, `Internal link`, `Excerpt`, `Categories and tags`, `URL change`, `Redirect`, `Search visibility`, `Structured data`, `robots.txt`, `llms.txt`, `Site tagline`, `Title template`. Status labels: `Waiting for you`, `Approved`, `Rejected`, `Live`, `Failed`, `Changed on your site`, `Undone`.
- Each item: page URL (or "Whole site"), reason, Current (or `Could not read`) vs Proposed; HTML types rendered sanitized; `robots_txt`/`llms_txt`/`schema_jsonld` shown as a line diff in monospace; `slug_change` shows old → new URL and "Adds a redirect from the old address."; `noindex` → `index` says "Lets Google show this page."; actions Approve / Edit then approve / Reject; WordPress items show "Applying…" until applied; manual items show `Copy`, step text per type (e.g. robots.txt: "Replace your robots.txt with this."), and `Mark as done` ("HUI checks your live page on the next daily check." for readable types); Live items show Undo; stale items show Refresh with "This changed on your site after HUI proposed it, so HUI didn't touch it."; auto-applied items carry `Automatic`.
- Bulk "Approve all N <type>" per type (not for `NEVER_AUTO` types, which approve one at a time). Empty state: "Nothing to review. HUI proposes fixes after each daily check." No key: `Add your AI key to get written fixes (titles, descriptions, alt text, FAQs, links). Fixes that need no AI still appear.` → `/account/ai`. Site card: `N to review`.

- [ ] **Step 1: Write failing tests** for the view (counts, filters, cross-site isolation) and the component states above. **Step 2–4:** FAIL → implement → PASS. Commit.

### Task 13: Settings tab — connection, automatic fixes, AI key summary

**Files:**
- Modify: `src/components/site/settings-content.tsx`
- Create: `src/components/site/connection-card.tsx`, `src/components/site/auto-switches.tsx`, `src/components/site/ai-key-summary.tsx`, `src/app/sites/[siteId]/settings/actions.ts` (Ruling P6)
- Test: `tests/app/settings-actions.test.ts`, `tests/components/connection-card.test.tsx`

**Interfaces:**
- Actions `connectWp(siteId, formData)`, `disconnectWp(siteId)`, `saveAutoTypes(siteId, types)` (keeps only types the connection supports and not in `NEVER_AUTO`). Section order: Site, Connection, AI key, Automatic fixes, Search Console.
- Connection card: manual → "HUI shows each fix for you to copy into your site." + WordPress form (address prefilled, username, Application Password, "Create one in WordPress under Users → Profile → Application Passwords."), plugin download `/downloads/hui-connector.zip`; connected → status, user, SEO plugin, plugin version, the one-click fix types grouped "Pages" / "Whole site", the Task 7/8 notes (plugin missing, plugin outdated, not an Administrator), last check, Disconnect.
- Automatic fixes: a switch per type the connection supports, all off, `NEVER_AUTO` types listed as "Always asks you first"; line "When on, HUI applies these fixes without asking and lists them in your daily report. You can undo any of them."
- AI key summary: provider, model, `keyMask`, "Change" → `/account/ai`; none → "No AI key yet".

- [ ] **Step 1: Write failing tests**: owner/beta checks; no secret in rendered props; `saveAutoTypes` drops unsupported and `NEVER_AUTO` types; manual site cannot enable switches. **Step 2–4:** FAIL → implement → PASS. Commit.

### Task 14: Full audit on your key (on demand)

**Files:**
- Modify: `src/lib/audit/pipeline.ts` (`isSupportedRunMode` accepts `paid`), `src/trigger/audit.ts` (paid → `loadProviderConfig(owner, "default")`; no key → fail with `Add your AI key to run a full audit.`), `src/components/site/loop-content.tsx`
- Create: `src/app/sites/[siteId]/loop/audit-actions.ts`
- Test: `tests/lib/audit/paid-mode.test.ts`, `tests/app/full-audit-action.test.ts`

**Interfaces:**
- `runFullAudit(siteId)`: beta owner with a key; `runs` `type: "audit"`, `mode: "paid"`, `tokenBudget` = `estimateAuditTokens(BETA_SAMPLE_SIZE)` (Ruling P7); refused over the monthly cap; one queued/running audit per site; estimate shown first. Paid audits never touch `platform_spend_daily` or free-audit claims; success enqueues proposals (Task 10).

- [ ] **Step 1: Write failing tests**: owner's config used (never `getFreeTierConfig`); no key → refused, no run; second click while running → refused; cap exceeded → refused. **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS, then `pnpm typecheck && pnpm lint && pnpm test` — PASS. Commit.

### Task 15: Deploy and dogfood (controller + Edmond)

- [ ] **Step 1:** Runbook Plan 5 section: migration 0010, worker then web, plugin zip, connect steps, the test protocol below.
- [ ] **Step 2 (Edmond's OK):** migration on Neon, worker deploy from the branch, then merge to main.
- [ ] **Step 3 (Edmond):** AI key at `/account/ai`; install the plugin on coffeeinformer.com; create an Application Password for an Administrator and type it into HUI; create one test post "HUI connector test" (image without alt, a broken internal link, a thin section, a long slug, no categories).
- [ ] **Step 4:** Propose fixes; on the test post, and for site-wide types on coffeeinformer itself, for every type the connection supports: approve → verify live → Undo → verify restored. robots.txt, llms.txt, tagline and title template are applied and undone within minutes. One stale case. Auto switches stay off. Record results in the runbook.
- [ ] **Step 5:** huiformula.com in manual mode: approve one item, paste it, Mark as done, confirm the next daily check marks it Live.
