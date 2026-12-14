# HUI Plan 5 — Your AI key, Review queue, WordPress connector Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A beta owner saves their own AI key, connects a WordPress site (with the HUI companion plugin) or stays in manual mode, and works a Review queue tab where HUI's proposed fixes (titles, meta descriptions, alt text, broken links, canonicals, section rewrites) are approved, applied with a stale check, verified and undone, all from the site workspace tabs.

**Architecture:** Four new tables (`ai_credentials`, `connections`, `change_items`, `site_settings`). A `Connector` interface with `wordpress` and `manual` implementations; WordPress talks to the WP REST API plus a small open-source PHP plugin (`hui-connector`) for SEO fields. Proposals come from a new `propose-changes` Trigger task that runs after each succeeded daily run or audit (deterministic items always; AI items only on the owner's key, within budget). Applying and undoing run in a `change-item` Trigger task that re-reads the live value first. The UI is server-rendered tabs plus server actions, owner- and beta-checked like Plan 4.

**Tech Stack:** Next.js 16.5 App Router (cacheComponents), Drizzle + Postgres (PGlite in tests), Trigger.dev v4.9.7, AI SDK (`ai`, `@ai-sdk/*`, already installed), vitest, pnpm, Node 22; PHP 7.4+ / WordPress 6.0+ for the plugin; `@wordpress/env` (Docker) for plugin checks.

**Spec:** `docs/superpowers/specs/2026-12-13-hui-dashboard-queue-connectors-design.md` (§1 Settings, §3, §4, §5 WordPress + URL mapping, §7, §8, §9 phase 2, §10), extending `docs/superpowers/specs/2026-12-11-mvp-design.md` (§2, §3, §4, §8). Read both. Articles (`new_article`) and Shopify are NOT in this plan.

## Global Constraints

- Read `node_modules/next/dist/docs/` before writing pages, layouts, server actions, forms (AGENTS.md). Session and DB reads inside `<Suspense>`; no `"use cache"` on user data.
- Owner-only and beta-only, as Plan 4: every page/action resolves the session user, owns the site (`getOwnedSite`) else `notFound()`, and `isBetaUser(user.email)` else the locked tab copy `This is part of the HUI beta. Ask hello@postearthholdings.com to join.`
- **Change types in this plan (exact strings):** `seo_title`, `meta_description`, `image_alt`, `broken_link_fix`, `canonical`, `content_edit`.
- **Statuses (exact strings):** `pending`, `approved`, `rejected`, `applied`, `failed`, `stale`, `rolled_back`.
- **Nothing goes live without approval while that type's auto switch is off. All auto switches default off.**
- Stale check before every write: re-read the live value through the connector; if it differs from the stored value (`current_value` for apply, `applied_value` for undo), write nothing and mark `stale` (apply) or keep `applied` with an error (undo).
- Store `pre_change_value` on every apply; undo writes it back.
- Secrets (AI keys, WordPress Application Passwords) encrypted with `encryptSecret` (`src/lib/crypto/secrets.ts`), shown only as `maskSecret` (last 4), never in client props, logs (log `err.name` only), errors or run rows. Errors stored for users pass through `sanitizeError` with the secret in the list.
- All requests to a customer's WordPress go through `safeFetch` / `safeDispatcher` (`src/lib/crawl/safe-fetch.ts`; no private addresses), with a 20 s timeout, `redirect: "manual"`, and only to the connected site URL.
- AI work runs only on the owner's key (`ai_credentials`), only through `runAiStep`, within the run's token budget and the optional monthly cap. HUI's free-tier key is never used for proposals.
- Data honesty: a value that could not be read is "Could not read", never an empty string shown as the current value. Costs are "estimated"; unknown model price says "Cost estimate unavailable", never $0.
- AI output is untrusted: plain-text fields are stripped of tags and newlines and length-checked; `content_edit` HTML is reduced to the allowlist `p, h3, ul, ol, li, strong, em, a[href]` before storing and again before writing.
- coffeeinformer.com is live: connector tests use one dedicated test post first; every change is rolled back after verification; auto switches stay off.
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Deploy order: migration → worker → web.

## Review Focus

1. The owner edits a post in WordPress after HUI proposed a change, then approves → item becomes `stale`, nothing written. Same for undo after a later edit. (Task 7 test)
2. A rejected proposal is re-proposed on the next run, or the same target gets two pending items → never: one pending item per site+target+type (newer supersedes), and a rejected identical proposal is not re-created. (Task 8 test)
3. AI returns script tags, `onclick` attributes or a 400-character "title" → stored values are clean and within limits, or the item is not created. (Task 8 test)
4. The WordPress site URL entered points at another host, a private IP, or redirects elsewhere → connect refused with clear copy, no request to the private address. (Task 6 test)
5. A transient WordPress 502 during apply → retried; a 401/403 (password revoked) → `failed` with a plain message and the connection marked `error`, no retry loop. (Task 7 test)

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

### Task 4: Connector interface, manual connector, content transforms

**Files:**
- Create: `src/lib/connectors/types.ts`, `src/lib/connectors/manual.ts`, `src/lib/connectors/html-fields.ts`, `src/lib/connectors/content.ts`, `src/lib/connectors/sanitize.ts`
- Test: `tests/lib/connectors/html-fields.test.ts`, `tests/lib/connectors/content.test.ts`, `tests/lib/connectors/sanitize.test.ts`, `tests/lib/connectors/manual.test.ts`

**Interfaces:**
- Produces:
  - `interface Connector { platform: "wordpress" | "manual"; supports(type: ChangeType): boolean; resolve(url: string): Promise<ChangeTarget>; read(type: ChangeType, target: ChangeTarget): Promise<ReadResult>; write?(type: ChangeType, target: ChangeTarget, value: string): Promise<void> }` with `type ReadResult = { ok: true; value: string | null } | { ok: false; reason: string; transient: boolean }`. Manual has no `write`.
  - `class ConnectorError extends Error { transient: boolean; authFailed: boolean }`.
  - `readFieldFromHtml(type, target, html): string | null` — `seo_title` = `<title>`, `meta_description`, `canonical` href, `image_alt` = alt of the `<img>` whose resolved `src` equals `target.imageSrc` (`null` when the img has no alt; ReadResult not-ok when the img is gone), `broken_link_fix` = outer HTML of the first `<a>` with that href (null when gone), `content_edit` = HTML from the `<h2>`/`<h3>` whose text equals `sectionHeading` up to the next heading of the same or higher level.
  - Content transforms on raw post HTML (also used by WordPress): `setImageAlt(html, src, alt)`, `unwrapLink(html, href)` (keeps the anchor text), `replaceSection(html, heading, newHtml)`, `getSection(html, heading)`, `getImageAlt(html, src)`, `getLink(html, href)`; each returns `null` when the target is not found exactly once (never guesses). Must preserve Gutenberg block comments outside the changed span; `replaceSection` wraps new paragraphs/lists in `<!-- wp:paragraph -->` / `<!-- wp:list -->` when the source uses block comments.
  - `sanitizePlainText(s, maxLen): string | null` (strip tags, collapse whitespace, reject empty or over `maxLen`); `sanitizeSectionHtml(html): string` (allowlist from Global Constraints, `a[href]` only `http(s)` or `/` paths, no attributes otherwise).
  - `manualConnector(fetchPage: (url) => Promise<string | null>): Connector` — `supports` everything, `resolve` → `{ url, objectType: null, objectId: null }`, `read` from the live HTML via `readFieldFromHtml`.

- [ ] **Step 1: Write failing tests** for every function above, including: two identical `<img>` srcs → `setImageAlt` returns null; block-comment content keeps its comments after `unwrapLink`; `sanitizeSectionHtml('<p onclick="x">Hi<script>a</script></p><img src=x>')` → `<p>Hi</p>`; `sanitizePlainText("<b>Hi</b>\nthere", 60)` → `"Hi there"`; 61-char title with max 60 → null.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** (use `parse5`/`cheerio` only if already a dependency — check `package.json`; otherwise the crawler's existing HTML parser). **Step 4: Run** — PASS. Commit.

### Task 5: WordPress companion plugin `hui-connector` (model: most capable)

**Files:**
- Create: `wordpress-plugin/hui-connector/hui-connector.php`, `wordpress-plugin/hui-connector/readme.txt`, `wordpress-plugin/hui-connector/LICENSE` (GPL-2.0-or-later), `scripts/build-wp-plugin.sh` (zips to `public/downloads/hui-connector.zip`), `wordpress-plugin/test/smoke.sh`, `wordpress-plugin/.wp-env.json`
- Test: `wordpress-plugin/test/smoke.sh` (runs against `npx @wordpress/env` with Yoast, then Rank Math, then AIOSEO, then none)

**Interfaces:**
- Produces REST routes (namespace `hui/v1`, auth = WordPress Application Password via core Basic auth):
  - `GET /hui/v1/status` (requires `edit_posts`) → `{ plugin: "hui-connector", version: "1.0.0", wp: <version>, seo: "yoast"|"rankmath"|"aioseo"|"none" }`.
  - `GET /hui/v1/meta/<id>` (requires `edit_post` on id; posts and pages) → `{ id, seo_title, meta_description, canonical, noindex }` — values exactly as stored by the active SEO plugin (`null` when unset; do NOT render templates).
  - `POST /hui/v1/meta/<id>` body any subset of `seo_title`, `meta_description`, `canonical` (must be an `http(s)` URL or empty to clear), `noindex` (bool) → writes through to the active plugin (Yoast `_yoast_wpseo_title`/`_yoast_wpseo_metadesc`/`_yoast_wpseo_canonical`/`_yoast_wpseo_meta-robots-noindex`; Rank Math `rank_math_title`/`rank_math_description`/`rank_math_canonical_url`/`rank_math_robots`; AIOSEO through its `aioseo_posts` model API; none → `_hui_seo_title`, `_hui_meta_description`, `_hui_canonical`, `_hui_noindex` printed in `wp_head` and the `pre_get_document_title` filter), then returns the new values read back.
  - Inputs sanitized with `sanitize_text_field` / `esc_url_raw`; nonces not used (REST + app password); no other endpoints; no options page; no outbound requests; uninstall removes only `_hui_*` meta.
- `smoke.sh`: for each SEO plugin mode, creates a post, writes all four fields, reads them back, checks the rendered `<head>` contains the title/description/canonical, and prints `PASS <mode>`.

- [ ] **Step 1: Write** `smoke.sh` and `.wp-env.json` (plugins: this plugin + the SEO plugin under test from wordpress.org).
- [ ] **Step 2: Run** `docker run --rm -v "$PWD/wordpress-plugin":/p php:8.2-cli php -l /p/hui-connector/hui-connector.php` and the smoke script — FAIL (no plugin).
- [ ] **Step 3: Implement** the plugin.
- [ ] **Step 4: Run** lint + `bash wordpress-plugin/test/smoke.sh` — `PASS yoast`, `PASS rankmath`, `PASS aioseo`, `PASS none`. If Docker is not running, report BLOCKED with the lint result; do not skip. Run `scripts/build-wp-plugin.sh`; commit the zip.

### Task 6: WordPress connector and connect flow (model: most capable)

**Files:**
- Create: `src/lib/connectors/wordpress.ts`, `src/lib/connectors/connections.ts`, `src/lib/connectors/registry.ts`
- Test: `tests/lib/connectors/wordpress.test.ts` (fake WP server via injected `FetchLike`), `tests/lib/connectors/connections.test.ts`

**Interfaces:**
- Consumes: Task 4 interface and transforms, Task 1 `connections`, `safeFetch`.
- Produces:
  - `wordpressConnector(conn: { wpUrl; wpUser; password; seoPlugin; capabilities }, fetch: FetchLike = safeFetch): Connector`.
    - `resolve(url)`: same host as `wpUrl` required; front page → `GET /wp-json/wp/v2/settings` `page_on_front` when set; else look up by last path slug in `posts` then `pages` (`context=edit`, `_fields=id,link,type`) and accept only an exact `link` match (trailing-slash-insensitive). Unmatched → `objectType: null` (manual for that item).
    - `read`/`write`: `seo_title`, `meta_description`, `canonical` via `/hui/v1/meta/<id>` (only when the plugin is present; else `supports` returns false for them); `image_alt`, `broken_link_fix`, `content_edit` via `GET/POST /wp/v2/{posts|pages}/<id>?context=edit` on `content.raw` with Task 4 transforms. `write` posts the full new `content` only after re-reading `content.raw` in the same call and applying the transform to that fresh copy.
    - HTTP 5xx/429/network/timeouts → `ConnectorError{transient:true}`; 401/403 → `authFailed:true`; 3xx → refused ("WordPress redirected; check the site address").
  - `connectWordPress(db, siteId, input: { wpUrl; wpUser; appPassword }, fetch?): Promise<{ ok: true } | { ok: false; error: string }>` — normalizes `wpUrl` to `https://host`; host must equal the site's domain or its `www.` twin; calls `GET /wp-json/wp/v2/users/me?context=edit` (requires `edit_posts`, `edit_pages`, `edit_others_posts`), `GET /hui/v1/status` (absent = plugin missing, still connects with fewer capabilities), and a test read of one post; stores encrypted password and `capabilities`.
  - `disconnectWordPress(db, siteId)`; `getConnectionSummary(db, siteId)` (no secret); `markConnectionError(db, siteId, message)`.
  - `connectorForSite(db, siteId): Promise<Connector>` — active WordPress connection → `wordpressConnector`; else `manualConnector(fetch via safeFetch)`.
- Error copy (exact): wrong host → `That address isn't this site. Use the WordPress address for <domain>.`; auth → `WordPress didn't accept that username and application password.`; missing capability → `That WordPress user can't edit posts and pages. Use an Administrator or Editor account.`; plugin missing (success with note) → `Connected. Install the HUI Connector plugin to let HUI change SEO titles, meta descriptions and canonicals.`

- [ ] **Step 1: Write failing tests** covering: resolve exact-link match, slug collision with different link → unmapped, front page; read/write each type; write re-reads before writing (a concurrent edit between read and write is preserved because the transform runs on the fresh copy, and returns null → error if the target vanished); 502 → transient; 401 → authFailed; private-IP `wpUrl` → refused with no fetch to it; other-host `wpUrl` → wrong-host copy; password never appears in any returned error or stored `lastError`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS. Commit.

### Task 7: Change items — state machine, apply and undo task, queue actions

**Files:**
- Create: `src/lib/queue/items.ts`, `src/lib/queue/apply.ts`, `src/trigger/change-item.ts`, `src/lib/queue/enqueue.ts`, `src/app/sites/[siteId]/queue/actions.ts`
- Modify: `trigger.config.ts` (nothing new in `WORKER_ENV` unless needed)
- Test: `tests/lib/queue/items.test.ts`, `tests/lib/queue/apply.test.ts`, `tests/app/queue-actions.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 4, 6.
- Produces:
  - `upsertProposal(db, draft: { siteId; type; target; currentValue: string | null; proposedValue; reason; findingCode?; sourceRunId?; mode }): Promise<{ id } | { skipped: "same_as_current" | "rejected_before" | "in_flight" }>` — skip when proposed = current; skip when a `rejected` item has the same targetKey+type+proposedValue; skip when an `approved` item exists for the targetKey+type; otherwise insert, or update the existing `pending` row (supersede).
  - `approveItem(db, itemId, userId, editedValue?: string)`, `rejectItem`, `bulkApprove(db, siteId, type, userId): Promise<number>`, `markDone(db, itemId, userId)` (manual only: `approved` + `markedDoneAt`), `refreshItem` (stale/failed → re-read current via connector → `pending`), `requestUndo(db, itemId)`; each enforces the allowed transitions and returns `false` on an illegal one. `editedValue` passes the same sanitizers as AI output.
  - `applyItem(db, itemId, connector, now): Promise<ChangeStatus>` — claim with `update … where status='approved' and mode='wordpress' and applied_at is null`; read → compare to `currentValue` (null-equal) → `stale` | write → read back → `applied` with `preChangeValue`, `appliedValue` | `failed` with sanitized error. `ConnectorError.transient` is re-thrown (task retries); `authFailed` → `failed` + `markConnectionError`.
  - `undoItem(db, itemId, connector, now)` — read must equal `appliedValue` else leave `applied` with error `Changed since HUI applied it; not undone.`; write `preChangeValue` → `rolled_back`.
  - Task `change-item` (`id: "change-item"`, payload `{ itemId: string; action: "apply" | "undo" }`, queue `change-item` with `concurrencyKey` = siteId and limit 1, `retry.maxAttempts` 3, non-transient errors abort). `enqueueChangeItem(itemId, action)` uses idempotency key `change:{itemId}:{action}:{updatedAt ms}`.
  - Server actions (owner + beta + item belongs to site): `approve(siteId, itemId, editedValue?)`, `reject`, `bulkApproveType(siteId, type)`, `markItemDone`, `refresh`, `undo`; WordPress approvals enqueue apply; all redirect to `/sites/{id}/queue?{filters}&q=<result>`.

- [ ] **Step 1: Write failing tests** (PGlite + fake connector): Review Focus 1 (edit after proposal → `stale`, no write; edit after apply → undo refused, still `applied`); approve twice applies once; reject then approve is illegal; bulkApprove approves only `pending` of that type for that site; supersede keeps one pending row; Review Focus 5 (502 rethrown as transient, 401 → `failed` + connection `error`); a different account's item id → 404.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS. Commit.

### Task 8: Proposals — deterministic items, AI items, auto mode, manual verification

**Files:**
- Create: `src/lib/queue/from-findings.ts`, `src/lib/queue/ai-proposals.ts`, `src/lib/queue/propose.ts`, `src/trigger/propose-changes.ts`
- Modify: `src/trigger/daily-run.ts`, `src/trigger/audit.ts` (enqueue proposals after success), `src/lib/daily/readout-types.ts` + `src/lib/daily/pipeline.ts` (`autoApplied`)
- Test: `tests/lib/queue/from-findings.test.ts`, `tests/lib/queue/ai-proposals.test.ts`, `tests/lib/queue/propose.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 2, 4, 6, 7; `runAiStep`, `TokenBudget`, `dbStepRecorder`.
- Produces:
  - `deterministicDrafts(findings: Finding[], pageUrl → snapshot)`: `BROKEN_INTERNAL_LINK` → one `broken_link_fix` per broken href (proposed = the anchor's inner text, i.e. the link removed, reason `Links to <href>, which returns <status>.`); `MISSING_CANONICAL` → `canonical` with proposed = the page's own final URL (reason `Tells Google this is the main version of the page.`).
  - `aiTargets(findings)`: pages needing `seo_title` (`MISSING_TITLE`, `TITLE_LENGTH`, `DUPLICATE_TITLE`), `meta_description` (`MISSING_META_DESC`, `META_DESC_LENGTH`, `DUPLICATE_META_DESC`), `image_alt` (`MISSING_ALT`, up to 10 images per page), `content_edit` (`THIN_CONTENT`, at most 2 pages per run, writer model).
  - AI schemas: page fixes `{ seoTitle?: string (30–60 chars), metaDescription?: string (70–160), alts?: { src: string; alt: string (≤125) }[] }` (one call per page, max 10 pages per run, `maxOutputTokens` 600); section rewrite `{ heading: string; html: string }` (one section only, chosen by the model from the page's H2/H3 list; never a whole page; `maxOutputTokens` 1,500). Prompts give the page URL, current title/meta/H1/headings/text sample (clipped with `clipToTokens`), the business type from the last audit, and the rule "use only facts present on the page; no claims, prices, stats or keyword stuffing".
  - `proposeChanges(db, args: { siteId; sourceRunId; proposalRunId }, deps: { connector; model?: LanguageModel; writerModel?: LanguageModel; generate? }): Promise<{ created: number; ai: "ran" | "no_key" | "over_cap" | "nothing_to_do" | "budget_hit" }>` — loads the source run's findings; resolves each target through the connector and reads `currentValue` through it (never from the crawl); each item's `mode` is `wordpress` only when the connector supports the type AND the target resolved to a post/page, else `manual` (its `currentValue` then read from the live page); upserts deterministic drafts; runs AI only when a key exists and `monthlyTokensUsed + estimate ≤ monthlyTokenCap` (when set); sanitizes AI output (Task 4) and drops anything that fails; auto: when the type is in `site_settings.autoTypes` and `connector.supports(type)` and mode is `wordpress`, approve as `auto=true` and enqueue apply. Also verifies manual items: each `approved` manual item with `markedDoneAt` → read live → equals proposed → `applied`; differs → back to `pending` with `error` `Not found on the live page yet.`
  - Task `propose-changes` (payload `{ siteId; sourceRunId }`; creates a `runs` row `type: "proposal"`, `mode: "paid"`, `tokenBudget: 60_000`; idempotency key `propose:{sourceRunId}`; `maxDuration` 900). Enqueued after a succeeded daily run and a succeeded `beta`/`paid` audit, only when `isAccountBeta` for the owner; enqueue failures are logged by name and never fail the source run.
  - `DailyReadout.autoApplied?: { id: string; type: ChangeType; url: string }[]` — auto items applied since the previous readout; shown on Overview as "Applied automatically" (absent/empty → section hidden).

- [ ] **Step 1: Write failing tests**: deterministic drafts for both codes; Review Focus 2 (second run with same findings creates nothing new; rejected identical proposal not re-created); Review Focus 3 (AI returns `<script>` title / 400-char title / `onclick` section → nothing stored for that field, others still stored); no key → deterministic only, `ai: "no_key"`, zero AI calls; cap reached → `over_cap`, zero AI calls; budget stops mid-run → `budget_hit` with partial items kept; auto off → items stay `pending`; auto on → `approved` + enqueue called; manual verification both outcomes; `currentValue` comes from `connector.read`, not the snapshot.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** the new tests and `tests/lib/daily` — PASS. Commit.

### Task 9: Review queue tab

**Files:**
- Modify: `src/app/sites/[siteId]/queue/page.tsx`, `src/components/dashboard/site-card.tsx`, `src/lib/dashboard/sites.ts` (pending count)
- Create: `src/lib/dashboard/queue.ts`, `src/components/site/queue-content.tsx`, `src/components/site/queue-item.tsx`, `src/components/site/propose-button.tsx`
- Test: `tests/lib/dashboard/queue.test.ts`, `tests/components/queue-item.test.tsx`, `tests/app/queue-page.test.tsx`

**Interfaces:**
- Consumes: Task 7 actions, Task 8 `propose-changes` enqueue.
- Produces: `buildQueueView(db, siteId, filters: { type?: ChangeType; status?: ChangeStatus }): Promise<QueueView>` (counts per status and type, items newest first, 50 per page); "Propose fixes now" action (`proposeNow(siteId)`) that enqueues `propose-changes` against the latest succeeded daily or audit run, rate-limited to once per hour per site, and shows the estimate `About N tokens on your key (estimated $X)` before confirming.
- UI copy and behaviour:
  - Type labels: `SEO title`, `Meta description`, `Image alt text`, `Broken link`, `Canonical URL`, `Section rewrite`. Status labels: `Waiting for you`, `Approved`, `Rejected`, `Live`, `Failed`, `Changed on your site`, `Undone`.
  - Each item: page URL, reason, Current (or `Could not read`) vs Proposed side by side; `content_edit` shows both as rendered sanitized HTML; Approve, Edit then approve (textarea), Reject; WordPress items show "Applying…" while approved without `appliedAt`; manual items show `Copy` and `Mark as done` with "HUI checks your live page on the next daily check."; Live items show Undo (manual: shows the old value to paste back and `Mark as undone`); Stale items show `Refresh` with "This changed on your site after HUI proposed it, so HUI didn't touch it."
  - Items applied by an auto switch carry the badge `Automatic`.
  - Bulk: "Approve all N <type>" per type with pending items.
  - Empty state: "Nothing to review. HUI proposes fixes after each daily check." No AI key: banner `Add your AI key to get written fixes (titles, descriptions, alt text). Fixes that need no AI still appear.` linking `/account/ai`.
  - Site card shows `N to review` when N > 0.

- [ ] **Step 1: Write failing tests** for the view (counts, filters, cross-site isolation) and component states above. **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS. Commit.

### Task 10: Settings tab — connection, auto switches, AI key summary

**Files:**
- Modify: `src/components/site/settings-content.tsx`, `src/app/sites/[siteId]/actions.ts`
- Create: `src/components/site/connection-card.tsx`, `src/components/site/auto-switches.tsx`, `src/components/site/ai-key-summary.tsx`, `src/app/sites/[siteId]/settings/actions.ts`
- Test: `tests/app/settings-actions.test.ts`, `tests/components/connection-card.test.tsx`

**Interfaces:**
- Consumes: Task 6 `connectWordPress`/`disconnectWordPress`/`getConnectionSummary`, Task 2 `getCredentialSummary`.
- Produces: actions `connectWp(siteId, formData)`, `disconnectWp(siteId)`, `saveAutoTypes(siteId, types: ChangeType[])` (only types the connector supports; manual sites show switches disabled with "Needs a WordPress connection"). Section order: Site, Connection, AI key, Automatic fixes, Search Console (existing card).
- Connection card: manual → explanation "HUI shows each fix for you to copy into your site." plus WordPress form (WordPress address prefilled with the site URL, username, Application Password with a link to WordPress's guide and the line "Create one in WordPress under Users → Profile → Application Passwords."); plugin download link `/downloads/hui-connector.zip`; connected → status, WordPress user, SEO plugin detected, which fix types are one-click, last check, Disconnect. Error states show the Task 6 copy.
- Auto switches: one switch per type, all off, with the line "When on, HUI applies these fixes without asking and lists them in your daily report. You can undo any of them."
- AI key summary: provider, model, `keyMask`, link "Change" → `/account/ai`; none → "No AI key yet" + link.

- [ ] **Step 1: Write failing tests**: connect action owner/beta checks; secret never in the rendered card props; auto types filtered to supported; non-WordPress site cannot enable switches. **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS. Commit.

### Task 11: Full audit on your key (on demand)

**Files:**
- Modify: `src/lib/audit/pipeline.ts` (`isSupportedRunMode` accepts `paid`), `src/trigger/audit.ts` (paid → `loadProviderConfig(owner, "default")`; no key → fail with `Add your AI key to run a full audit.`), `src/components/site/loop-content.tsx`
- Create: `src/app/sites/[siteId]/loop/audit-actions.ts`
- Test: `tests/lib/audit/paid-mode.test.ts`, `tests/app/full-audit-action.test.ts`

**Interfaces:**
- Produces: `runFullAudit(siteId)` action: beta owner with an AI key; creates `runs` `type: "audit"`, `mode: "paid"`, `tokenBudget` from `estimateAuditTokens` for 100 pages (existing `src/lib/audit/estimate.ts`) and refuses when it would exceed the monthly cap; at most one queued/running audit per site; shows the estimate before starting ("About N tokens on your key (estimated $X)"). Paid audits never touch `platform_spend_daily` or free-audit claims. On success, Task 8's hook enqueues proposals.

- [ ] **Step 1: Write failing tests**: paid run uses the owner's config (never `getFreeTierConfig`); no key → refused, no run; second click while running → refused; cap exceeded → refused. **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS, then the full suite `pnpm typecheck && pnpm lint && pnpm test` — PASS. Commit.

### Task 12: Deploy and dogfood (controller + Edmond)

- [ ] **Step 1:** Runbook: add Plan 5 section (migration 0010, worker then web, plugin zip, connect steps, the coffeeinformer test protocol below).
- [ ] **Step 2 (needs Edmond's OK):** run migration 0010 on Neon, deploy the worker from the branch, then merge to main (Vercel).
- [ ] **Step 3 (Edmond):** add his AI key at `/account/ai`; on coffeeinformer.com install the plugin zip and create an Application Password (Edmond types it into HUI himself); create one dedicated test post "HUI connector test" with an image without alt text, a broken internal link and a thin section.
- [ ] **Step 4:** Propose fixes on coffeeinformer; for each of the six types on the test post: approve → verify on the live page → Undo → verify restored. Then edit the test post in WordPress before approving one item → confirm `Changed on your site`. Auto switches stay off. Record results in the runbook.
- [ ] **Step 5:** huiformula.com in manual mode: approve one item, paste it, Mark as done, confirm the next daily check marks it Live.
