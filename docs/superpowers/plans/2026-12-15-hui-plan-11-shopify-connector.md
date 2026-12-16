# HUI Plan 11 — Shopify connector (public App Store app) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A merchant installs HUI from Shopify, approves its permissions, lands in HUI, signs in and links the store to one site, without ever typing a store address. From then on the existing review queue applies, checks and undoes SEO titles, meta descriptions, body sections, link fixes and image alt text on products, collections, pages and blog articles, and the article writer publishes to the store's blog (hidden when the site publishes as draft) and unpublishes. The store pays through Shopify; uninstall, reinstall and Shopify's privacy webhooks are handled; the app is tested on a development store, then submitted for App Store review. Snack Plushies follows after approval.

**Architecture:** No new queue or publish machinery. A `shopifyConnector` implements the existing `Connector` interface (`src/lib/connectors/types.ts`) and is returned by `connectorForSite` for an active Shopify connection, so `applyItem` / `undoItem` (`src/lib/queue/apply.ts`), `proposeChanges` and `publishArticle` / `unpublishArticle` (`src/lib/articles/publish.ts`) run unchanged apart from losing their hard-coded `"wordpress"` checks. Shopify is reached only through one GraphQL client (cost-based throttling, fixed error copy) that gets its token from a token store which refreshes Shopify's expiring offline tokens under a row lock. The app is **public and standalone (not embedded)**: Shopify opens the App URL, HUI runs the OAuth authorization code grant at once, stores the tokens in a per-store **installation** row, and only then asks for a HUI sign-in on `/shopify/link`, where a sealed "store pass" cookie from the signed Shopify request lets that browser link that store to a site. Whether a store is paying comes from Shopify App Pricing through the Partner API and feeds a per-site entitlement. One webhook route verifies the HMAC on the raw body, like `/api/stripe/webhook`.

**Tech Stack:** Next.js 16.5 App Router (cacheComponents; route handlers and server actions — read `node_modules/next/dist/docs/app/api-reference/file-conventions/route.md` and `app/getting-started/route-handlers.md` first), Drizzle + Postgres (PGlite in tests), Trigger.dev v4.9.7, vitest, pnpm, `node:crypto`. Shopify GraphQL Admin API `2026-10` and Partner API. No Shopify SDK, no App Bridge, no new dependency.

**Spec:** `docs/superpowers/specs/2026-12-15-shopify-connector-design.md` (draft, revised 2026-12-16 for a public app — do not start until Edmond has approved it and answered its Open decisions; this plan assumes the recommended defaults, in particular 1 standalone, 2 one Shopify plan per store, 3 a connected store needs its own Shopify plan, 5 storefront password). It extends `docs/superpowers/specs/2026-12-13-hui-dashboard-queue-connectors-design.md` (§4, §5, §6). Read both.

**Shopify app (already registered by Edmond, 2026-12-15):** Partner organisation "Hui Formula" (Partner org id `5401113`, Dev Dashboard org id `255135993`); public app "HUI", app id `460680069121`, configuration version `v1-setup`: App URL `https://huiformula.com/api/shopify/install`, redirect `https://huiformula.com/api/shopify/callback`, not embedded, scopes `write_products,write_content,write_files`, webhooks API `2026-10`, privacy `https://huiformula.com/privacy`, terms `https://huiformula.com/terms`. Public distribution waits on the one-time App Store registration fee. A second, unused custom-distribution app also named HUI (`460675612673`) exists in the same organisation: never use its credentials (spec Open decision 7).

## Before executing

1. Edmond has approved the spec, paid the App Store registration fee, and created a **development store** in the Hui Formula organisation (Dev Dashboard → Stores, with generated test data). There is **no live Shopify call before Task 8**: a token only exists after the OAuth routes do. The first real call is Task 9.
2. Re-read `src/lib/connectors/*`, `src/lib/queue/apply.ts`, `src/lib/queue/propose.ts`, `src/lib/articles/publish.ts`, `src/lib/billing/entitlement.ts`, `src/lib/billing/site-limit.ts` and adapt file references to their current shape. Plans 9 and 10 run after this one and expect `connector.supports(...)` checks, never `platform === "wordpress"`.
3. Check `drizzle/meta/_journal.json` for the next free migration number (`0019` is claimed by plan 9 `revise_articles`, so expect `0020` or later).
4. Confirm every GraphQL field and argument named below against the `2026-10` Admin schema, and the Partner API ones against its schema, by introspection (or shopify.dev) before writing a document. Names here were checked on 2026-12-15 / 16; a mismatch is a plan bug to report, not to guess around.
5. Requirement numbers below (2.3.1 and so on) refer to `https://shopify.dev/docs/apps/launch/shopify-app-store/app-store-requirements`. Re-read that page before Tasks 8 and 16; it changes.

## Global Constraints

- **Nothing goes live without approval while that type's auto switch is off. All auto switches default off.** The Shopify connector adds no auto behaviour of its own.
- **Install starts in Shopify, never in HUI.** No form, action or page asks for a store address or builds an authorize URL from user input (requirement 2.3.1). The only source of a shop domain is a Shopify-signed request.
- **OAuth before any UI** (2.3.2, 2.3.4): `/api/shopify/install` never renders HTML and never asks for a HUI sign-in; with no working token for the shop it redirects straight to Shopify's authorize page.
- **Linking needs the store pass.** A store is linked to a site only by a signed-in account whose browser holds an unexpired store pass for that shop, issued by `/api/shopify/install` or `/api/shopify/callback` after HMAC verification. Session, ownership (`getOwnedSite`, else 404) and the paused state are re-checked in every action, using the `requirePaidOwner` pattern in `src/app/(app)/sites/[siteId]/settings/actions.ts`. The webhook route has no session: its only authority is the HMAC.
- **Billing goes through Shopify** (1.2). No Stripe checkout, price or upgrade link is shown for a Shopify-connected site. A `mode: "shopify"` apply or a Shopify publish runs only while the store's Shopify plan is active (or the account is on the beta list). "Paying" is what the Partner API last said; URL parameters and webhook payloads never grant access, and a Partner API failure never changes the stored answer.
- **Secrets:** access and refresh token in `shopify_installations.access_enc` / `refresh_enc`, storefront password in `site_settings.storefront_password_enc`, each `encryptSecret(value, context)` with its own `SECRET_CONTEXT`. Never in client props, URLs HUI keeps, run rows, `lastError`, item errors or logs. Logs carry `err.name`, topic and shop domain only: never a token, the client secret, the Partner API token, an OAuth `code`, a webhook body, a storefront password, or article/body text. Every stored error passes `sanitizeError` with both tokens in the list.
- **HMAC before anything else:** `/api/shopify/install` and `/api/shopify/callback` verify the query HMAC, the webhook route verifies `X-Shopify-Hmac-Sha256` over the raw body, with `timingSafeEqual` after a length check. A failed webhook HMAC answers **401**.
- **Shop domain** always matches `^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$` (anchored both ends) before it is used in a URL. All Shopify requests go through `safeFetch` (`src/lib/crawl/safe-fetch.ts`), `redirect: "manual"`, 20 s timeout, to `https://<shop>/admin/...` only (Partner API: its own fixed host only).
- **API:** `SHOPIFY_API_VERSION = "2026-10"`; endpoint `https://<shop>/admin/api/2026-10/graphql.json`; header `X-Shopify-Access-Token`. Token endpoint `https://<shop>/admin/oauth/access_token`; authorize `https://<shop>/admin/oauth/authorize`. GraphQL only, no REST (2.2.4).
- **Scopes (exact):** `write_products`, `write_content`, `write_files`. The callback refuses a grant missing any of them. No query ever selects a customer, order or `comments` field (protected customer data stays at level 0).
- **Tokens expire:** access 1 hour, refresh 90 days, rotating. Code exchange sends `expiring=1`. Refresh when under 5 minutes remain, inside a transaction holding `select … for update` on the installation row. HUI does not start a new OAuth round for a store whose token still works (a new grant retires the token a worker may be using).
- **IP allowlist:** Shopify must be called only from Vercel functions (project `hui`, `iad1`) and Trigger.dev workers (`us-east-1`). The Dev Dashboard allowlist is networks AS922, AS14618, AS16509 limited to the United States; it is enforced from Task 15 on. No Shopify call from a build step, a script on a laptop or another region.
- **Framing:** the site-wide `Content-Security-Policy: frame-ancestors 'none'` in `next.config.ts` stays as it is (the rule for a standalone app); no route under `/shopify` or `/api/shopify` loosens it.
- **Shopify change types (exact):** `seo_title`, `meta_description`, `content_edit`, `broken_link_fix`, `internal_link`, `image_alt` on objects `product`, `collection`, `page`, `article`. Everything else is manual on Shopify. `faq_section` / `summary_block` stay out until the spec's Open decision 10 is closed.
- **Stale check, pre-change value, read-back, undo:** unchanged, all in `applyItem` / `undoItem`. The connector's `read` returns the Admin API value (`null` = nothing set), never the rendered page; a value it could not read is `ok: false`.
- **HUI never deletes store content.** No `articleDelete`, `productDelete`, `pageDelete`, `fileDelete` anywhere.
- **Items are applied only by the platform they were proposed for:** `item.mode` must equal `connector.platform`.
- Body HTML written to Shopify passes `sanitizeSectionHtml`; titles and descriptions pass `sanitizePlainText`; handles pass `sanitizeSlug`.
- Route handlers export only HTTP method functions (cacheComponents does not allow `dynamic` / `runtime` exports).
- Tests never touch the network: every fetch is an injected `FetchLike`; the fake store is `tests/helpers/fake-shopify.ts`. Test shop domains look real (`hui-dev-test.myshopify.com`).
- Commit trailer: `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`. Deploy order: migration → worker → web. Do not create git branches unless Edmond asks.

## Review Focus

1. **The owner edits a product's SEO title (or description body) in Shopify admin after HUI proposed a change, then approves** → the item becomes `stale` and no mutation is sent; the same for Undo after a later edit (stays `applied` with `UNDO_CHANGED_MESSAGE`). Pinned in Task 5 (`goes stale when the SEO title changed in Shopify after the proposal`, `undo is refused when the value changed since HUI applied it`).
2. **A forged or replayed install request, callback or webhook:** wrong `hmac`, `shop=evil.myshopify.com.attacker.com`, a `state` that doesn't match the cookie, a callback for a shop other than the one in the state, a webhook with a bad signature → no token request is made, nothing is stored, no store pass is issued, webhook answers 401. Pinned in Task 3 (`rejects a shop that only starts with a myshopify domain`, `rejects a tampered query`), Task 8 (`callback with a bad hmac makes no token request`, `install with a bad hmac is 400 and sets no cookie`) and Task 12 (`bad signature is 401 and changes nothing`).
3. **Someone who never came from the store's Shopify admin tries to take the store:** a signed-in account with no store pass, an expired pass, a pass for another shop, a pass issued before the store was uninstalled and reinstalled, or a second account using a valid pass for a store already linked elsewhere → nothing is linked. A site whose domain is not the store's is refused. Pinned in Task 7 (`refuses a store whose primary domain is another site`, `refuses a store already linked to another account`) and Task 8 (`linking without a store pass is refused`, `a pass older than the current installation is refused`).
4. **The access token expires while two tasks run for the same store** (a `change-item` apply and a `publish-article`), or Shopify rejects the refresh token → exactly one refresh request, both callers get the new token, the rotated refresh token is the one stored; a rejected refresh marks the installation and connection `error`, fails the item with the reconnect copy, and is not retried. Pinned in Task 4 (`two concurrent callers refresh once`, `a rejected refresh marks the installation and its connection broken and is not retried`).
5. **A URL that looks like an object but isn't that one:** `/blogs/news/gift-guide` and `/blogs/recipes/gift-guide` share a handle; `/collections/all`; `/collections/toys/products/bear`; `/fr/products/bear`; a URL on another host → the right article, unmapped, the product, the product, refused. HUI must never write to the wrong object. Pinned in Task 5 (`resolve` table test).
6. **A store without an active Shopify plan, or a forged "you paid" signal:** an approved item on an unpaid store is not written; the welcome link called with someone else's `shop` or an invented `plan_handle` grants nothing; a Partner API outage leaves a paying store paying and an unpaid store unpaid; a store's Shopify plan never makes another site of the account paid. Pinned in Task 10 (`an unpaid store's approved item is not applied and Shopify is never called`, `a Partner API failure keeps the last known answer`, `a store's plan covers only its own site`) and Task 11 (`the welcome link trusts no parameter`).
7. **The app is removed in Shopify admin** (webhook delivered twice, or a late retry arriving after a reinstall), then installed again → tokens wiped and connection `disconnected` once, auto switches cut, plan recorded as none, a queued apply then fails with the not-connected copy without calling Shopify; the late delivery after a reinstall changes nothing; opening the App URL after a reinstall goes to OAuth again, not to HUI's UI. Pinned in Task 12 (`uninstall wipes tokens and disconnects`, `a delivery older than the installation is ignored`, `duplicate delivery is acknowledged once`) and Task 8 (`install for an uninstalled store goes to Shopify's authorize page`).

---

### Task 1: Schema, migration, types

**Files:**
- Modify: `src/lib/db/schema.ts`, `src/lib/queue/types.ts`, `src/lib/connectors/types.ts`, `src/lib/crypto/secrets.ts`, `src/lib/account/delete.ts`, `.env.example`
- Create: `drizzle/<next>_shopify_connector.sql` (via `pnpm db:generate --name shopify_connector`; next free number)
- Test: `tests/lib/db/shopify-schema.test.ts`, `tests/lib/queue/types.test.ts` (extend), `tests/lib/account/delete.test.ts` (extend), `tests/lib/crypto/secrets.test.ts` (extend)

**Interfaces:**
- Produces (schema):
  - `shopifyInstallations` (`shopify_installations`), one row per store: `shopDomain` text primary key; `shopGid` text; `shopName` text; `shopPrimaryHost` text; `appId` text not null (the client id that issued the tokens); `scopes` text; `status` text not null `$type<"active" | "error" | "uninstalled">()`; `accessEnc` text not null default `""`; `refreshEnc` text; `tokenExpiresAt`, `refreshExpiresAt` timestamptz; `installedAt` timestamptz not null; `uninstalledAt` timestamptz; `lastError` text; `billingPlan` text; `billingStatus` text not null default `"none"` `$type<"active" | "none">()`; `billingCheckedAt` timestamptz; `updatedAt` timestamptz not null default now.
  - `connections.platform` `$type<"wordpress" | "shopify">()`. `wpUrl`, `wpUser` keep `notNull()` and gain `.default("")` (Shopify rows leave them empty; no type change ripples through WordPress code). New nullable columns `shopDomain` text (`shop_domain`) and `connectedAt` timestamptz. A Shopify row's `secretEnc` is `""`: its tokens live on the installation. `uniqueIndex("connections_shop_uq").on(shopDomain).where(sql\`platform = 'shopify' and status <> 'disconnected'\`)`.
  - `siteSettings.storefrontPasswordEnc` text nullable (`storefront_password_enc`).
  - `changeItems.mode` `$type<ItemMode>()` (no SQL change).
  - `articles.wpPostId` and `articles.categoryId` → `bigint(..., { mode: "number" })` (SQL: `ALTER COLUMN ... SET DATA TYPE bigint`, the only non-additive statement; safe widening).
  - `shopifyWebhookEvents` (`shopify_webhook_events`): `id` text primary key (the `X-Shopify-Webhook-Id`), `topic` text not null, `shopDomain` text not null, `receivedAt` timestamptz not null default now.
- Produces (`src/lib/queue/types.ts`):
  - `export type ItemMode = "wordpress" | "shopify" | "manual";`
  - `export const APPLY_MODES = ["wordpress", "shopify"] as const; export type ApplyMode = (typeof APPLY_MODES)[number];`
  - `export function isApplyMode(mode: ItemMode): mode is ApplyMode`
  - `ChangeTarget.objectType: "post" | "page" | "site" | "product" | "collection" | "article" | null` (`targetKey` unchanged: `product:123`, `article:456|sec:Care`).
- Produces (`src/lib/connectors/types.ts`): `Connector.platform: "wordpress" | "shopify" | "manual"`. No other interface change.
- Produces (`src/lib/crypto/secrets.ts`): `SECRET_CONTEXT.shopifyAccessToken(shopDomain) = \`shopify_installations:access_enc:${shopDomain}\``, `SECRET_CONTEXT.shopifyRefreshToken(shopDomain) = \`shopify_installations:refresh_enc:${shopDomain}\``, `SECRET_CONTEXT.storefrontPassword(siteId) = \`site_settings:storefront_password_enc:${siteId}\``.
- `.env.example`, one comment line each: `SHOPIFY_CLIENT_ID=`, `SHOPIFY_CLIENT_SECRET=`, `SHOPIFY_APP_HANDLE=`, `SHOPIFY_APP_LISTING_URL=`, `SHOPIFY_PARTNER_ORG_ID=`, `SHOPIFY_PARTNER_APP_ID=`, `SHOPIFY_PARTNER_API_TOKEN=`.
- `deleteAccount`: for every shop the account's sites are connected to, delete its `shopifyWebhookEvents` rows and its `shopifyInstallations` row (tokens go with it) before `connections`. HUI cannot uninstall the app from the store; the account-deletion copy gains "Also remove HUI under Apps in your Shopify admin."

- [ ] **Step 1: Write failing tests**
  - `shopify-schema.test.ts`: `a second live connection for the same shop is refused` (two sites, same `shopDomain`, both `active` → throws); `a disconnected row does not block a new connection for that shop`; `one installation per shop` (second insert throws); `stores a 13-digit article id and blog id` (`wpPostId: 5551234567890`, `categoryId: 98123456789` round-trip as numbers); `a duplicate webhook id is refused`.
  - `types.test.ts`: `targetKey` gives `product:812|img:/a.jpg` and `article:77`; `isApplyMode("manual")` is false, `"shopify"` true.
  - `secrets.test.ts`: `an access-token blob does not open with the refresh-token context` (same shop); `a WordPress-context blob does not open with a Shopify context`.
  - `delete.test.ts`: `deletes the installation and webhook events for the account's shop`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/db/shopify-schema.test.ts tests/lib/queue/types.test.ts tests/lib/crypto/secrets.test.ts tests/lib/account/delete.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** schema, types, contexts, migration. Read the generated SQL: only `ADD COLUMN`s, the two `SET DEFAULT ''`, the two `SET DATA TYPE bigint`, the two new tables and the index.
- [ ] **Step 4: Run** the same tests plus `pnpm typecheck` — Expected: PASS (typecheck will list every `"wordpress"` literal Task 2 must touch; fix only what blocks compilation here).
- [ ] **Step 5: Commit** `feat(shopify): installation table, shopify item mode, 64-bit post ids`

### Task 2: Platform-neutral queue and publish seams

Remove every assumption that the only writing connector is WordPress, with no behaviour change for WordPress sites. All existing tests must stay green untouched except where they assert WordPress-worded copy that is now produced by a function.

**Files:**
- Create: `src/lib/connectors/platform-copy.ts`
- Modify: `src/lib/queue/apply.ts`, `src/lib/queue/items.ts`, `src/lib/queue/propose.ts`, `src/lib/queue/ai-proposals.ts`, `src/lib/dashboard/queue.ts`, `src/lib/dashboard/article.ts`, `src/lib/articles/publish.ts`, `src/lib/articles/copy.ts`, `src/lib/connectors/connections.ts` (`markConnectionError`), `src/app/(app)/sites/[siteId]/queue/actions.ts`, `src/components/site/queue-item.tsx`, `src/components/site/article-review.tsx`, `src/app/(app)/sites/[siteId]/articles/[articleId]/page.tsx`
- Test: `tests/lib/queue/apply.test.ts`, `tests/lib/queue/propose.test.ts`, `tests/lib/queue/ai-proposals.test.ts`, `tests/lib/articles/publish.test.ts` (extend each with a fake `platform: "shopify"` connector)

**Interfaces:**
- Consumes: Task 1 (`ItemMode`, `isApplyMode`, `Connector.platform`).
- Produces (`platform-copy.ts`):
  - `export type WritePlatform = "wordpress" | "shopify";`
  - `export const PLATFORM_NAME: Record<WritePlatform, string>` = `WordPress`, `Shopify`.
  - `export function authFailedItemMessage(p: WritePlatform): string` (WordPress text unchanged: today's `AUTH_FAILED_ITEM_MESSAGE`; Shopify: `Shopify stopped accepting HUI's access. Open HUI from Apps in your Shopify admin to reconnect, then Refresh this item.`)
  - `export function notConnectedItemMessage(p: WritePlatform): string`, `export function differentMessage(p: WritePlatform): string`, `export function connectionAuthMessage(p: WritePlatform): string` (WordPress: `AUTH_MESSAGE` from `wp-client.ts`; Shopify: `SHOPIFY_RECONNECT_MESSAGE`, defined here and re-used by Task 4).
  - `export function publishCopy(p: WritePlatform): typeof PUBLISH_COPY` (WordPress returns today's `PUBLISH_COPY` object; Shopify the same keys with "Shopify" wording; `gone` = `This blog post was already removed in Shopify.`).
- Produces (changed behaviour, same signatures):
  - `apply.ts` `canWrite(connector, item)`: `isApplyMode(item.mode) && connector.platform === item.mode && typeof connector.write === "function" && connector.supports(item.type, item.target)`. Every `eq(changeItems.mode, "wordpress")` becomes `inArray(changeItems.mode, [...APPLY_MODES])`. Messages come from `platform-copy.ts` keyed by `item.mode`.
  - `export async function secretsFor(db: Db, siteId: string): Promise<string[]>` (stays exported from `apply.ts`; now returns, for a Shopify row, the decrypted access and refresh tokens of the store's installation; for WordPress, what it returns today). `markConnectionError` scrubs with the same list.
  - `propose.ts`: `mode` = `connector.platform` when `connector.platform !== "manual" && connector.supports(type, target)`, else `"manual"`. The `seo_template` and `robotsTxt` branches stay keyed on `connector.supports("seo_template")` / `connector.robotsTxt`, not on the platform name.
  - `ai-proposals.ts`: `canDo` / `wp()` become `connector.platform !== "manual" && connector.supports(type, target)`. New `const WORDPRESS_ONLY: ChangeType[] = ["post_terms", "site_tagline", "seo_template", "excerpt"]`: not proposed at all when `connector.platform === "shopify"`.
  - `publish.ts`: `connector.platform !== "wordpress"` → `connector.platform === "manual"`; `writeMeta` builds its target with `objectType: connector.platform === "shopify" ? "article" : "post"`; copy from `publishCopy(connector.platform)`.
  - `dashboard/queue.ts` and `dashboard/article.ts`: `mode: ItemMode`; `canUndo` uses `isApplyMode(row.mode)`; `ArticleView.platform: "wordpress" | "shopify" | "manual"` from the connection row's `platform`; `articleCategories` asks `connector.categoryOptions` regardless of platform. UI checks `view.platform === "wordpress"` become `view.platform !== "manual"`.

- [ ] **Step 1: Write failing tests**
  - `apply.test.ts`: `applies a shopify-mode item through a shopify connector`; `a shopify-mode item is not applied by a wordpress connector` (→ `failed` with the not-connected copy, `write` never called); `auth failure on a shopify item uses the Shopify reconnect copy`.
  - `propose.test.ts`: `mode is shopify when the shopify connector supports the type, manual when it does not`.
  - `ai-proposals.test.ts`: `does not propose categories, tagline, excerpt or title templates for a Shopify site` (zero AI calls for those sources).
  - `publish.test.ts`: `publishes through a shopify connector and writes the meta description to an article target`; `not-connected copy names Shopify`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/queue tests/lib/articles/publish.test.ts` — Expected: new tests FAIL, old PASS.
- [ ] **Step 3: Implement.** `grep -rn '"wordpress"' src` afterwards: remaining hits are only in `wordpress.ts`, `wp-*.ts`, `connections.ts` (WordPress functions), `registry.ts`, `platform-copy.ts`, schema/type unions.
- [ ] **Step 4: Run** `pnpm vitest run tests/lib/queue tests/lib/articles tests/lib/dashboard tests/components/queue-item.test.tsx tests/components/article-review.test.tsx tests/app/queue-actions.test.ts` and `pnpm typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `refactor(queue): apply and publish through any writing connector`

### Task 3: Shopify OAuth primitives

**Files:**
- Create: `src/lib/connectors/shopify-oauth.ts`
- Test: `tests/lib/connectors/shopify-oauth.test.ts`

**Interfaces:**
- Consumes: `deriveSubkey`, `sealWithKey`, `openWithKey` (`src/lib/crypto/secrets.ts`); `safeFetch`, `FetchLike`; `sanitizeError`.
- Produces:
  - `export const SHOPIFY_SCOPES = ["write_products", "write_content", "write_files"] as const;`
  - `export const SHOPIFY_STATE_COOKIE = "hui_shopify_auth"; export const SHOPIFY_STATE_PATH = "/api/shopify"; export const SHOPIFY_STATE_TTL_SECONDS = 10 * 60;`
  - `export const SHOPIFY_PASS_COOKIE = "hui_shopify_store"; export const SHOPIFY_PASS_TTL_SECONDS = 60 * 60;` (path `/`, `httpOnly`, `secure` in production, `sameSite: "lax"`)
  - `export function shopifyApp(): { clientId: string; clientSecret: string } | null` (from env; null when either is unset).
  - `export function isShopDomain(shop: string): boolean` — the only shop check. There is **no** function that turns user input into a shop domain (requirement 2.3.1).
  - `export function verifyQueryHmac(params: URLSearchParams, clientSecret: string): boolean` — drops `hmac`, sorts the rest by key, joins `key=value` with `&`, HMAC-SHA256 hex, constant-time compare.
  - `export function verifyWebhookHmac(rawBody: string, header: string | null, clientSecret: string): boolean` — base64 HMAC-SHA256 of the raw body.
  - `export interface ShopifyAuthState { shop: string; nonce: string; exp: number }` — not bound to an account: nobody is signed in yet.
  - `export function sealShopifyState(shop: string, now?: number): { cookie: string; nonce: string }` and `export function openShopifyState(cookie: string | undefined, now?: number): ShopifyAuthState | null` (HKDF info `"hui/shopify-state"`, AAD = cookie name; same shape as `sealWpAuthState` / `openWpAuthState`).
  - `export interface ShopifyStorePass { shop: string; installedAt: number; exp: number }`
  - `export function sealStorePass(p: Pick<ShopifyStorePass, "shop" | "installedAt">, now?: number): string` and `export function openStorePass(cookie: string | undefined, now?: number): ShopifyStorePass | null` (HKDF info `"hui/shopify-pass"`, AAD = cookie name).
  - `export function buildShopifyAuthorizeUrl(shop: string, clientId: string, redirectUri: string, nonce: string): string`
  - `export const shopifyRedirectUri = (base: string) => \`${base.replace(/\/+$/, "")}/api/shopify/callback\`;`
  - `export interface ShopifyTokens { accessToken: string; refreshToken: string; scopes: string[]; accessExpiresAt: Date; refreshExpiresAt: Date }`
  - `export async function exchangeShopifyCode(shop: string, code: string, app: { clientId: string; clientSecret: string }, fetch?: FetchLike, now?: Date): Promise<ShopifyTokens>` — POST form `client_id`, `client_secret`, `code`, `expiring=1`.
  - `export async function refreshShopifyTokens(shop: string, refreshToken: string, app: { clientId: string; clientSecret: string }, fetch?: FetchLike, now?: Date): Promise<ShopifyTokens>` — POST form `grant_type=refresh_token`.
  - Both token calls throw `ConnectorError`: `authFailed` for 400/401 (`invalid_request`, `invalid_grant`), `transient` for 5xx/429/network/timeout; the message is fixed copy, never the response body. A response without `refresh_token` or `expires_in` is `authFailed` with `Shopify didn't give HUI a refreshable token.`
  - `export function missingScopes(granted: string[]): string[]` (a granted `write_x` satisfies `write_x`; returns the required scopes not granted).

- [ ] **Step 1: Write failing tests**: `accepts a myshopify domain and nothing else`; `rejects a shop that only starts with a myshopify domain` (`a.myshopify.com.attacker.com`, `a.myshopify.com/x@evil.com`, `https://a.myshopify.com`, empty, 300 chars); `verifies Shopify's documented query signature` (build the expected hex in the test with `createHmac`); `rejects a tampered query` (one changed value; a missing `hmac`; an `hmac` of another length); `verifies and rejects a webhook body signature`; `state opens only with the right key, unexpired`; `a store pass does not open as a state cookie, nor a state as a pass`; `an expired store pass does not open`; `code exchange sends expiring=1 and never puts the secret in a thrown message`; `a 401 on refresh is authFailed, a 502 is transient`; `missingScopes(["write_products","write_content"])` → `["write_files"]`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/connectors/shopify-oauth.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(shopify): OAuth, HMAC and store-pass primitives`

### Task 4: GraphQL client, token store, fake store (model: most capable)

**Files:**
- Create: `src/lib/connectors/shopify-client.ts`, `src/lib/connectors/shopify-tokens.ts`, `tests/helpers/fake-shopify.ts`
- Test: `tests/lib/connectors/shopify-client.test.ts`, `tests/lib/connectors/shopify-tokens.test.ts`

**Interfaces:**
- Consumes: Task 1 `shopifyInstallations` and contexts; Task 3 `refreshShopifyTokens`, `shopifyApp`, `isShopDomain`; `markConnectionError`; `ConnectorError`; `readBody`; `SHOPIFY_RECONNECT_MESSAGE` (Task 2).
- Produces (`shopify-client.ts`):
  - `export const SHOPIFY_API_VERSION = "2026-10"; export const SHOPIFY_TIMEOUT_MS = 20_000; export const SHOPIFY_MAX_BYTES = 10_000_000;`
  - `export const SHOPIFY_FORBIDDEN_MESSAGE = "Shopify didn't let HUI do this (HTTP 403). The app may be missing a permission, or Shopify blocked where the request came from.";` `export const SHOPIFY_UNAVAILABLE_MESSAGE = "This Shopify store isn't available right now.";`
  - `export class ShopifyError extends ConnectorError { readonly status: number; readonly code: string | null }`
  - `export interface ShopifyClient { shopDomain: string; query<T = unknown>(document: string, variables?: Record<string, unknown>): Promise<T>; }`
  - `export function shopifyClient(opts: { shopDomain: string; getToken: (o?: { force?: boolean }) => Promise<string>; fetch?: FetchLike; sleep?: (ms: number) => Promise<void> }): ShopifyClient`
  - Behaviour: 401 → `getToken({ force: true })` and one retry; a second 401 → `authFailed`. 403 → `SHOPIFY_FORBIDDEN_MESSAGE`, not transient, **not** `authFailed`. 402/404/423 → `SHOPIFY_UNAVAILABLE_MESSAGE`, not transient. 429/5xx/network/timeout → transient. 3xx → refused. GraphQL `errors[].extensions.code === "THROTTLED"` → wait `ceil((requestedQueryCost − currentlyAvailable) / restoreRate)` seconds (1–10 s) and retry, at most `2` times, then transient. Any other `errors[]` → non-transient `ShopifyError` with fixed copy `Shopify couldn't run HUI's request.` Before each request, when the last seen `currentlyAvailable` is under `100`, wait until `restoreRate` has restored it (≤ 5 s).
  - `export function userErrorMessage(errors: { message?: unknown }[] | undefined): string | null` — first message, tags stripped, ≤ 200 chars; the connector throws a non-transient `ConnectorError` with it.
- Produces (`shopify-tokens.ts`):
  - `export const REFRESH_MARGIN_MS = 5 * 60_000; export const KEEPALIVE_WINDOW_MS = 30 * 24 * 60 * 60_000;`
  - `export async function getShopifyAccessToken(db: Db, shopDomain: string, opts?: { force?: boolean; fetch?: FetchLike; now?: Date }): Promise<string>` — one transaction: lock the installation row; no row or not `active` → `ConnectorError` (`notConnectedItemMessage("shopify")`, not transient); token still good and not forced → decrypt and return; else refresh, store both tokens and expiries (`force` is ignored when `tokenExpiresAt` moved since the caller's read, i.e. another caller already refreshed). `authFailed` from the refresh → after the transaction, `markInstallationError(db, shopDomain, SHOPIFY_RECONNECT_MESSAGE)` and re-throw; transient → re-throw, row untouched.
  - `export async function markInstallationError(db: Db, shopDomain: string, message: string): Promise<void>` — installation `status: "error"`, `lastError`; the site connected to that shop, if any, through `markConnectionError`. The message passes `sanitizeError` with both tokens.
  - `export async function keepShopifyTokensFresh(db: Db, now: Date, fetch?: FetchLike): Promise<{ refreshed: number; failed: number }>` — active installations (linked to a site or not) with `refreshExpiresAt < now + KEEPALIVE_WINDOW_MS`; errors counted, logged by name only.
- Produces (`tests/helpers/fake-shopify.ts`): `export function fakeShopify(opts?: FakeShopifyOptions): { fetch: FetchLike; calls: FakeShopifyCall[]; store: FakeStore }` — an in-memory store behind a `FetchLike`: `/admin/oauth/access_token` (code and refresh grants, rotating refresh tokens, configurable rejection), and `/admin/api/2026-10/graphql.json` answering the operations Tasks 5, 6, 7 and 13 use by operation name, with `extensions.cost.throttleStatus`, switchable `THROTTLED`, `userErrors`, HTTP status overrides, and a hook to mutate the store between two calls (an owner's edit in Shopify admin). It also answers the Partner API endpoint for `activeSubscription` (Task 10) and the storefront password page (Task 14), each switchable. Follows `tests/helpers/fake-wp.ts` in shape.

- [ ] **Step 1: Write failing tests**
  - `shopify-client.test.ts`: `sends the token header to the versioned endpoint on the shop's own host`; `waits out THROTTLED by the restore rate, then succeeds` (injected `sleep` called with 2000 for cost 300, available 100, rate 100); `gives up after two throttled retries as transient`; `401 forces one token refresh and retries once`; `403 is not authFailed and not transient`; `502 is transient`; `a redirect is refused`; `no token in any thrown message`.
  - `shopify-tokens.test.ts`: `returns the stored token while it has more than five minutes left`; `refreshes and stores the rotated pair when it is about to expire`; `two concurrent callers refresh once` (`Promise.all` of two calls → one refresh request in `calls`, both resolve to the new token); `a rejected refresh marks the installation and its connection broken and is not retried` (both `error`, `lastError` is the reconnect copy and contains neither token; a second call makes no request); `a 502 on refresh leaves the row untouched`; `an uninstalled store gives the not-connected error without a request`; `keepalive refreshes only installations within 30 days of refresh expiry, linked or not`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/connectors/shopify-client.test.ts tests/lib/connectors/shopify-tokens.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the fake first, then client, then tokens.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(shopify): GraphQL client with cost throttling and token refresh`

### Task 5: Shopify connector — URL mapping and SEO fields (model: most capable)

**Files:**
- Create: `src/lib/connectors/shopify.ts`
- Test: `tests/lib/connectors/shopify.test.ts`

**Interfaces:**
- Consumes: Task 4 `ShopifyClient`, `userErrorMessage`; `Connector`, `ReadResult`, `ConnectorError`; `sanitizePlainText`; the locale-prefix rule in `src/lib/topics/page-kind.ts` (export and reuse its helper rather than copying the regex).
- Produces:
  - `export type ShopifyObjectType = "product" | "collection" | "page" | "article";`
  - `export const SHOPIFY_TYPES: ChangeType[] = ["seo_title", "meta_description", "content_edit", "broken_link_fix", "internal_link", "image_alt"];`
  - `export function shopifyCapabilities(scopes: string[]): ChangeType[]` — all of `SHOPIFY_TYPES` when `write_products` and `write_content` are granted, else `[]`. `image_alt` stays listed without `write_files` (images inside body HTML need no file scope; see Task 6 for product media).
  - `export function shopifyGid(objectType: ShopifyObjectType, id: number): string` (`gid://shopify/Product/812` …) and `export function gidTail(gid: string): number | null`.
  - `export interface ShopifyConn { shopDomain: string; primaryHost: string; shopName: string; scopes: string[]; capabilities: ChangeType[] }`
  - `export function shopifyConnector(conn: ShopifyConn, client: ShopifyClient): Connector` — `platform: "shopify"`.
    - `supports(type, target?)`: `conn.capabilities.includes(type)` and, when a target is given, its `objectType` is one of the four and `objectId !== null`.
    - `resolve(url)`: host must be `conn.primaryHost`, its `www.` twin, or `conn.shopDomain` (else throws a non-transient `ConnectorError`, as WordPress does for another host); strip one locale prefix; map per the spec §6 table using `productByIdentifier(identifier: { handle })`, `collectionByIdentifier(identifier: { handle })`, `pages(first: 5, query: "handle:<h>")`, `articles(first: 10, query: "handle:<h>") { nodes { id handle blog { handle } } }`; exactly one exact match → `{ url, objectType, objectId: gidTail(id) }`; otherwise `{ url, objectType: null, objectId: null }`. Reserved collection handles (`all`, `vendors`, `types`) and any extra path segment → unmapped.
    - `read("seo_title" | "meta_description", target)`: `<object>(id:) { metafield(namespace: "global", key: "title_tag" | "description_tag") { value } }` → `value` or `null`; object missing → `{ ok: false, reason: "This page no longer exists in Shopify.", transient: false }`.
    - `write("seo_title" | "meta_description", target, value)`: non-null → `metafieldsSet(metafields: [{ ownerId, namespace: "global", key, type: "single_line_text_field", value }])`; `null` → `metafieldsDelete(metafields: [{ ownerId, namespace: "global", key }])`. `userErrors` → non-transient `ConnectorError`.
  - Text limits for the two fields follow `TEXT_LIMIT` in `wordpress.ts` (move it to `values.ts` or import it; do not duplicate the numbers).

- [ ] **Step 1: Write failing tests** (connector on `fakeShopify`)
  - `resolve` table (Review Focus 4): `/products/bear` → product; `/collections/toys/products/bear` → the same product; `/fr/products/bear` → product; `/collections/toys` → collection; `/collections/all`, `/collections/toys/blue` → unmapped; `/pages/about` → page; `/blogs/news/gift-guide` and `/blogs/recipes/gift-guide` → two different articles; `/blogs/news` → unmapped; `/` → unmapped; the myshopify host maps like the primary host; another host throws.
  - `reads null when the SEO title was never set`; `sets, reads back and clears the SEO title of each of the four object types`; `a userError fails the write with Shopify's message, scrubbed`.
  - Through `applyItem` / `undoItem` with a `mode: "shopify"` item: `applies a meta description and stores the pre-change value`; `goes stale when the SEO title changed in Shopify after the proposal` (fake's between-calls hook edits the metafield; assert no `metafieldsSet` in `calls`); `undo restores nothing-set by deleting the metafield`; `undo is refused when the value changed since HUI applied it`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/connectors/shopify.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Keep each GraphQL document a named constant with its operation name (the fake dispatches on it).
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(shopify): connector with handle mapping and SEO fields`

### Task 6: Shopify connector — body sections, links, image alt (model: most capable)

**Files:**
- Modify: `src/lib/connectors/shopify.ts`
- Test: `tests/lib/connectors/shopify-content.test.ts`

**Interfaces:**
- Consumes: `getSection`, `replaceSection`, `getLink`, `unwrapLink`, `phraseState`, `linkPhrase`, `unlinkPhrase`, `getImageAlt`, `setImageAlt`, `removeImageAlt` (`src/lib/connectors/content.ts`); `linkedForm` (`html-fields.ts`); `sanitizeSectionHtml`; `normalizeValue`. Mirror how `wordpress.ts` uses them for the same change types (same value shapes, so `normalizeValue` and the queue UI need no change).
- Produces (inside `shopifyConnector`):
  - Body field per object: product `descriptionHtml` (`productUpdate(product: { id, descriptionHtml })`), collection `descriptionHtml` (`collectionUpdate(input: { id, descriptionHtml })` — in `2026-10` the argument is `input: CollectionInput!`; `2027-01` renames it to `collection: CollectionUpdateInput`; confirm by introspection and leave a comment), page `body` (`pageUpdate(id:, page: { body })`), article `body` (`articleUpdate(id:, article: { body })`).
  - `read` / `write` for `content_edit` (target `sectionHeading`), `broken_link_fix` (`linkHref`, `anchorText`), `internal_link` (`anchorText`, `linkTo`): every write re-reads the body in the same call and applies the transform to that fresh copy; a transform that returns `null` (target not found exactly once) → non-transient `ConnectorError` `HUI couldn't find that part of the page in Shopify any more.` with nothing written.
  - `image_alt` (target `imageSrc`):
    - Product: `product(id:) { media(first: 50) { nodes { id alt ... on MediaImage { image { url } } } } }`; match by `export function sameShopifyImage(a: string, b: string): boolean` (same `cdn.shopify.com` path file name after dropping the query string and a `_<w>x<h>` / `_<w>x` size suffix). Exactly one media match → read `alt` (empty string reads as `null`), write `fileUpdate(files: [{ id, alt }])` (`null` writes `""`). No media match → fall through to an inline `<img>` in `descriptionHtml`.
    - Collection, page, article: inline `<img>` in the body only, via `getImageAlt` / `setImageAlt` / `removeImageAlt`.
    - Neither found, or more than one media match → `{ ok: false, reason: "HUI couldn't find that image in Shopify.", transient: false }`.
  - `supports("image_alt", target)` is true for the four object types; a product-media write when `write_files` was not granted fails with `SHOPIFY_FORBIDDEN_MESSAGE` from the client (no silent skip).

- [ ] **Step 1: Write failing tests**: `rewrites one section of a product description and leaves the rest byte-identical`; same for an article body; `a concurrent edit to another section between read and write is kept` (fake hook edits another section before the mutation; HUI's write contains it); `a section heading that no longer exists writes nothing`; `unlinks a broken link and undo restores it`; `links a phrase once and refuses when it now appears twice`; `sameShopifyImage` cases (`…/files/bear_800x.jpg?v=1` vs `…/files/bear.jpg?v=9&width=1200` → same; different file names → different); `sets alt on the one matching product media image through fileUpdate`; `two media images with the same file name → could not read`; `sets alt on an inline image in a page body`; `read-back differing from what was sent fails the item with what is live now` (fake stores a normalised body; through `applyItem`, expect `failed` and the `differentMessage("shopify")` text).
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/connectors/shopify-content.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm vitest run tests/lib/connectors` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(shopify): body sections, link fixes and image alt text`

### Task 7: Installation, linking and registry

**Files:**
- Create: `src/lib/connectors/shopify-installation.ts`
- Modify: `src/lib/connectors/connections.ts` (`ConnectionSummary`, `getConnectionSummary`, `refreshConnection`, `keepAllowedAutoTypes`), `src/lib/connectors/registry.ts`, `src/lib/daily/prune.ts`
- Test: `tests/lib/connectors/shopify-installation.test.ts`, `tests/lib/connectors/connections.test.ts` (extend), `tests/lib/daily/prune.test.ts` (extend or create beside the existing prune tests)

**Interfaces:**
- Consumes: Tasks 1, 3, 4, 5; the existing add-site function behind `src/components/dashboard/add-site-form.tsx`'s action (find it; do not copy its rules).
- Produces (`shopify-installation.ts`):
  - `export const wrongStoreMessage = (domain: string) => \`That store isn't this site. Choose the site for ${domain}.\`;` `export const STORE_TAKEN_MESSAGE = "This store is already connected to another HUI account.";` `export const STORE_LINKED_ELSEWHERE_MESSAGE = "This store is already connected to another of your sites. Disconnect it there first.";` `export const scopesMissingMessage = "Shopify didn't give HUI every permission it asked for. Remove HUI in your Shopify admin and install it again.";` `export const UNINSTALLED_MESSAGE = "HUI was removed from this Shopify store.";` `export const WORDPRESS_FIRST_MESSAGE = "Disconnect WordPress first.";`
  - `export type ShopifyResult<T = object> = ({ ok: true } & T) | { ok: false; error: string };`
  - `export async function saveInstallation(db: Db, input: { shop: string; tokens: ShopifyTokens; appId: string }, fetch?: FetchLike, now?: Date): Promise<ShopifyResult<{ installedAt: Date }>>` — `missingScopes` → refused, nothing stored; one query `shop { id name myshopifyDomain primaryDomain { host } }` with the new token (a client built on the token directly); `myshopifyDomain` must equal `input.shop`; upsert the installation: `status: "active"`, both tokens encrypted with their contexts, expiries, `shopGid`, `shopName`, `shopPrimaryHost`, `appId`, `scopes`, `installedAt: now`, `uninstalledAt: null`, `lastError: null` (billing columns untouched). A connection for this shop that is `disconnected` only because of an uninstall (`lastError === UNINSTALLED_MESSAGE`) or `error` becomes `active` again with `capabilities: shopifyCapabilities(scopes)`. Errors pass `sanitizeError` with both tokens.
  - `export interface LinkOptions { store: { shopDomain: string; name: string | null; primaryHost: string | null }; linkedSiteId: string | null; takenByAnotherAccount: boolean; matchingSites: { id: string; domain: string }[]; newSiteDomain: string | null }`
  - `export async function linkOptions(db: Db, accountId: string, shop: string): Promise<LinkOptions | null>` — null when there is no `active` installation. `matchingSites` = the account's sites whose domain equals the primary host or the myshopify host (www-insensitive, same `bare` rule as `normalizeWpUrl`). `newSiteDomain` = the primary host when no site matches.
  - `export async function linkShopifyStore(db: Db, input: { accountId: string; siteId: string; shop: string }): Promise<ShopifyResult>` — installation `active`; site owned by the account (else `{ ok: false }` with fixed copy; callers 404); site domain matches as above else `wrongStoreMessage`; a live connection for this shop on a site of another account → `STORE_TAKEN_MESSAGE`, on another site of this account → `STORE_LINKED_ELSEWHERE_MESSAGE`; the site has an active WordPress connection → `WORDPRESS_FIRST_MESSAGE`; upsert on `connections.siteId`: `platform: "shopify"`, `status: "active"`, `shopDomain`, `secretEnc: ""`, `capabilities: shopifyCapabilities(scopes)`, `connectedAt`, `lastCheckedAt`, `lastError: null`, `wpUrl: ""`, `wpUser: ""`, WordPress-only columns nulled; then `keepAllowedAutoTypes`.
  - `export async function unlinkShopifyStore(db: Db, siteId: string, reason?: string): Promise<void>` — connection `status: "disconnected"`, `capabilities: []`, `lastError: reason ?? null`; then `keepAllowedAutoTypes`. The installation and its tokens are untouched (the app is still installed).
  - `export async function markUninstalled(db: Db, shop: string, at: Date): Promise<void>` — installation `status: "uninstalled"`, `accessEnc: ""`, `refreshEnc: null`, expiries null, `billingStatus: "none"`, `billingPlan: null`, `uninstalledAt: at`; then `unlinkShopifyStore(siteId, UNINSTALLED_MESSAGE)` for the connected site, if any.
  - `export async function installationWorks(db: Db, shop: string, fetch?: FetchLike): Promise<boolean>` — `active` and one `shop { id }` query through the normal client succeeds; `authFailed` → false (and the installation is already marked by the token store); a transient error → true (do not push a merchant through OAuth because Shopify hiccuped).
  - `export async function refreshShopifyConnection(db: Db, siteId: string, fetch?: FetchLike): Promise<void>` — re-reads `shop { name primaryDomain { host } }` through the normal client; updates the installation's name and primary host and the connection's `lastCheckedAt`; a transient error leaves both as they were.
- Produces (`connections.ts`): `ConnectionSummary` becomes `WordPressSummary | ShopifySummary`; `ShopifySummary = { platform: "shopify"; status; shopDomain: string; shopName: string | null; capabilities: ChangeType[]; lastCheckedAt: Date | null; lastError: string | null; note: string | null }` (Task 11 adds the plan fields). `refreshConnection` dispatches on `row.platform`. No field of either summary holds a secret.
- Produces (`registry.ts`): `connectorForSite` returns `shopifyConnector({ … }, shopifyClient({ shopDomain, getToken: (o) => getShopifyAccessToken(db, shopDomain, { ...o, fetch }), fetch }))` for an active Shopify connection whose installation is `active`; anything else as today.
- Produces (`prune.ts`): `pruneSiteData` also calls `keepShopifyTokensFresh(db, now)`, calls `refreshShopifyConnection` for each active Shopify connection (a bounded number per run; this is also the worker's daily Admin API call), and deletes `shopify_webhook_events` older than 30 days.

- [ ] **Step 1: Write failing tests**: `saves an installation with both tokens encrypted, before any site exists`; `refuses a grant missing write_files and stores nothing`; `refuses when the store says it is another shop`; `offers the account's site whose domain is the store's primary domain`; `offers a new site when none matches`; `links the store and the summary holds no token`; `refuses a store whose primary domain is another site`; `refuses a store already linked to another account`; `refuses a second site of the same account`; `refuses a site with an active WordPress connection`; `unlink keeps the installation and cuts auto types to none`; `uninstall wipes both tokens, clears the plan and disconnects the site`; `reinstalling reactivates the site that was linked before`; `connectorForSite gives the shopify connector only when connection and installation are both active`; `a refreshed connection picks up a changed primary domain`; `prune refreshes an installation near refresh expiry, re-checks each active Shopify connection and drops old webhook events`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/connectors/shopify-installation.test.ts tests/lib/connectors/connections.test.ts tests/lib/daily` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same plus `pnpm typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(shopify): store installations and linking a store to a site`

### Task 8: Install and callback routes, link page, Settings

**Files:**
- Create: `src/app/api/shopify/install/route.ts`, `src/app/api/shopify/callback/route.ts`, `src/app/(app)/shopify/link/page.tsx`, `src/app/(app)/shopify/link/actions.ts`, `src/components/site/link-shopify-form.tsx`
- Modify: `src/app/(app)/sites/[siteId]/settings/actions.ts`, `src/components/site/connection-card.tsx`, `src/components/site/settings-content.tsx`, `src/app/(app)/sites/[siteId]/settings/page.tsx` (flash), `src/app/privacy/page.tsx`
- Test: `tests/app/shopify-install.test.ts`, `tests/app/shopify-callback.test.ts`, `tests/app/shopify-link.test.ts`, `tests/app/settings-actions.test.ts` (extend), `tests/components/connection-card.test.tsx` (extend), `tests/components/legal.test.tsx` (extend)

**Interfaces:**
- Consumes: Tasks 3, 7; `getSessionUser`, `getOwnedSite`, `safeEqual` (`src/lib/gsc/oauth.ts`). Model both routes on `src/app/api/wp/callback/route.ts` (303 redirects with `NO_STORE` headers, state cookie always cleared). Session and DB reads on the page sit inside Suspense (cacheComponents).
- Produces (routes; neither reads a HUI session):
  - `GET /api/shopify/install` — Shopify's App URL. App not configured → 503 text. `verifyQueryHmac` and `isShopDomain(shop)` else 400, no cookie. `installationWorks(shop)` → set the store pass (`sealStorePass({ shop, installedAt })`) → 303 `/shopify/link`. Otherwise (never installed, uninstalled, broken token) → set the state cookie (`sealShopifyState(shop)`, path `SHOPIFY_STATE_PATH`) → 303 `buildShopifyAuthorizeUrl(...)`. No HTML in any branch.
  - `GET /api/shopify/callback` — in this order: state cookie opens and the `state` param equals its nonce (`safeEqual`); `verifyQueryHmac`; `isShopDomain(shop)` and `shop === state.shop`; only then `exchangeShopifyCode`; then `saveInstallation`. Success → store pass → 303 `/shopify/link`. Failure → 303 `/shopify/link?problem=expired` (state) or `?problem=failed` (everything else), no pass. The state cookie is cleared on every outcome. No `code`, `hmac` or token is logged or left in a redirect URL.
- Produces (`/shopify/link`, inside the signed-in app shell; a signed-out visitor goes to sign-in with `next=/shopify/link`, and sign-up returns here after email verification):
  - `?problem=` shows fixed copy keyed by the flag (never text from the URL): expired → `That took too long. Open HUI from Apps in your Shopify admin to try again.`; failed → `Shopify didn't finish connecting HUI. Open HUI from Apps in your Shopify admin to try again.`
  - No store pass, an expired one, or one whose `installedAt` differs from the installation's → `Open HUI from Apps in your Shopify admin to connect your store.` Nothing about any store is shown.
  - With a valid pass: `linkOptions`. `linkedSiteId` → redirect to that site's Settings. `takenByAnotherAccount` → `STORE_TAKEN_MESSAGE`. Otherwise `LinkShopifyForm`: the store's name and address, a radio per matching site, and `Add <newSiteDomain> to HUI` when there is none; button `Connect this store`.
  - `export interface LinkShopifyState { error?: string }`
  - `export async function linkShopifyStoreAction(_prev: LinkShopifyState, formData: FormData): Promise<LinkShopifyState>` — session; the store pass re-opened and re-checked against the installation (the shop comes from the pass, never from the form); `siteId` from the form must be one of `matchingSites`, or `"new"` → the existing add-site function for `newSiteDomain` under its own rules; `linkShopifyStore`; clear the pass; redirect to the site's Settings `?shopify=connected` (Task 11 inserts the plan step).
- Produces (Settings actions): `export async function disconnectShopifyAction(siteId: string): Promise<void>` — `requirePaidOwner`-style checks without the paid check (a store without a plan must still be able to disconnect; allowed while paused), `unlinkShopifyStore`, redirect `?shopify=disconnected`. There is **no** start-connect action.
- Produces (UI): the Connection card shows, for a site with no live connection, the WordPress form and a Shopify block: `Run a Shopify store? Install HUI from the Shopify App Store. Shopify asks you to approve it, then brings you back here. Nothing changes in your store until you approve it.` with the link button `Install HUI from the Shopify App Store` (`SHOPIFY_APP_LISTING_URL`, `rel="noopener"`); when that variable is empty: `HUI for Shopify isn't in the Shopify App Store yet.` and no button. No store address field anywhere. Connected Shopify: store name and `shopDomain`, status, the one-click types grouped `Products`, `Collections`, `Pages`, `Blog posts`, last check, `Disconnect` with the line `Disconnecting here doesn't remove the app or stop its Shopify charge. To do that, remove HUI under Apps in your Shopify admin.`; `lastError` shown when status is `error` or `disconnected`. Privacy page gains a Shopify paragraph and list item beside the WordPress ones (what is stored: store address and name, encrypted access; what is sent: approved changes and articles; no customer or order data; what is deleted after uninstall).

- [ ] **Step 1: Write failing tests** (mocks as in `tests/app/wp-callback.test.ts`; fetch = `fakeShopify`)
  - `shopify-install.test.ts`: `a new store goes straight to Shopify's authorize page with a state cookie and no HTML`; `install for an uninstalled store goes to Shopify's authorize page`; `an installed store with a working token skips OAuth and gets a store pass`; `install with a bad hmac is 400 and sets no cookie`; `install never reads the HUI session` (works signed out).
  - `shopify-callback.test.ts`: `stores the installation and redirects to the link page with a store pass, signed out`; `callback with a bad hmac makes no token request`; `a state nonce that doesn't match makes no token request`; `a shop different from the one in the state is refused`; `a grant missing a scope stores nothing`; `the state cookie is cleared on every outcome`; `no code or hmac survives in the redirect URL`.
  - `shopify-link.test.ts`: `a signed-out visitor is sent to sign-in and comes back`; `linking without a store pass is refused`; `a pass older than the current installation is refused`; `the shop comes from the pass, not from the form` (a forged `shop` field is ignored); `a site id that isn't one of the offered sites is refused`; `links the matching site and clears the pass`; `"new" adds the store's domain as a site and links it`; `a store taken by another account shows the taken message and no form`.
  - `settings-actions.test.ts`: `disconnectShopifyAction rejects a non-owner (404)`; `works on a paused site and for a store without a plan`.
  - `connection-card.test.tsx`: `an unconnected site shows the App Store link and no store address field`; `shows the not-available line when the listing URL is unset`; `a connected store shows no token and the four groups`; `shows the removed-from-store message after an uninstall`.
- [ ] **Step 2: Run** `pnpm vitest run tests/app/shopify-install.test.ts tests/app/shopify-callback.test.ts tests/app/shopify-link.test.ts tests/app/settings-actions.test.ts tests/components/connection-card.test.tsx tests/components/legal.test.tsx` — Expected: FAIL.
- [ ] **Step 3: Implement** (read the Next.js route handler and server action docs named in Tech Stack first).
- [ ] **Step 4: Run** the same plus `pnpm typecheck && pnpm lint` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(shopify): install from Shopify and link the store to a site`

### Task 9: First real install on the development store (controller + Edmond)

This replaces the old "one real call before Task 1" pre-flight. It is the first time HUI talks to Shopify. Stop and report if any step fails; do not build further on an unproven connection.

**Files:**
- Modify: `docs/runbook-deploy.md` (start the "Plan 11 (Shopify)" section: what was observed below)

- [ ] **Step 1 (Edmond's OK):** put `SHOPIFY_CLIENT_ID` / `SHOPIFY_CLIENT_SECRET` of app `460680069121` (not `460675612673`) in Vercel and Trigger.dev; apply the migration on Neon, deploy the worker, then the web app. Tasks 1–8 are inert for everyone else: nothing can install a draft public app except a development store.
- [ ] **Step 2 (Edmond):** in the Dev Dashboard confirm the IP allowlist holds networks 922, 14618, 16509 limited to United States, with **Enforce off**.
- [ ] **Step 3 (Edmond):** Dev Dashboard → app HUI → Installs → Install app → the development store. Expected: Shopify's permission prompt, then HUI's `/shopify/link` without any store-address question; sign in; `Add <store>.myshopify.com to HUI`; Settings shows the store connected. Write down whether the permission prompt appeared at install or at authorize.
- [ ] **Step 4: Live call from both hosts.** Vercel: press the Connection card's check (`refreshShopifyConnection`) → last check updates. Trigger.dev: run the daily prune task once from the Trigger.dev dashboard (it calls `refreshShopifyConnection`, an Admin API call from the worker) → last check updates again. Any 403 → stop: the allowlist or the hosts have changed.
- [ ] **Step 5 (Edmond):** Dev Dashboard → IP allowlist → Test against recent traffic → Run test (results can lag a few minutes). Expected: both of HUI's addresses pass. Record the two egress addresses and their networks in the runbook. Leave enforcement off until Task 15.
- [ ] **Step 6:** Remove the app in the store's admin, install again → OAuth runs again and the site reconnects (the uninstall webhook is Task 12; until then HUI notices through the rejected token). Open HUI from Apps in the store's admin while installed → lands on the site without a new OAuth round.
- [ ] **Step 7 (for Task 14):** with a browser's network panel on the development store's storefront password page, write down the form's action, method and field names, the cookie it sets, and the store's `robots.txt`. Put them in the runbook.
- [ ] **Step 8: Commit** `docs: first Shopify development-store install, observations`

### Task 10: Shopify billing and per-site entitlement

Assumes spec Open decisions 2 and 3 at their recommended defaults. If Edmond chooses otherwise, re-plan this task and Task 11 before starting.

**Files:**
- Create: `src/lib/billing/shopify-billing.ts`
- Modify: `src/lib/billing/entitlement.ts`, `src/lib/billing/site-limit.ts`, `src/lib/daily/entitlement.ts`, `src/lib/daily/prune.ts`, `src/lib/queue/apply.ts`, `src/lib/articles/publish.ts`, `src/lib/connectors/platform-copy.ts`, every `hasPaidAccess(await getAccountEntitlement(...))` call under `src/app/(app)/sites/[siteId]/**` (grep; they become site-level)
- Test: `tests/lib/billing/shopify-billing.test.ts`, `tests/lib/billing/entitlement.test.ts` (extend), `tests/lib/billing/site-limit.test.ts` (extend), `tests/lib/queue/apply.test.ts` (extend), `tests/lib/articles/publish.test.ts` (extend)

**Interfaces:**
- Consumes: Task 1 billing columns; `safeFetch`; `isBetaUser`; `enforceSiteLimit`.
- Produces (`shopify-billing.ts`):
  - `export function shopifyPartner(): { orgId: string; appId: string; appHandle: string; token: string } | null` (from env; null when any is unset).
  - `export function planSelectionUrl(shopDomain: string, appHandle: string): string` — Shopify's hosted plan page for that store, `https://admin.shopify.com/store/<store handle>/charges/<app handle>/pricing_plans` (copy the exact pattern from `shopify.dev/docs/apps/launch/billing/shopify-app-pricing`; store handle = the shop domain without `.myshopify.com`).
  - `export interface ShopifyPlan { planHandle: string; trialEndsAt: Date | null; cancelAtEndOfCycle: boolean }`
  - `export async function fetchActiveSubscription(shopGid: string, cfg: NonNullable<ReturnType<typeof shopifyPartner>>, fetch?: FetchLike): Promise<ShopifyPlan | null>` — Partner API root query `activeSubscription(appId:, shopId:)` (endpoint, id formats and field names from the Partner API `2026-10` reference). `null` = Shopify says no subscription. Any HTTP or GraphQL error throws; an error is never read as "no subscription". The token never appears in a thrown message.
  - `export const SHOPIFY_BILLING_STALE_MS = 6 * 60 * 60_000; export const SHOPIFY_BILLING_MIN_GAP_MS = 30_000;`
  - `export async function refreshShopifyBilling(db: Db, shopDomain: string, opts?: { fetch?: FetchLike; now?: Date; maxAgeMs?: number }): Promise<"active" | "none" | "unknown">` — no `active` installation or Partner API not configured → `"unknown"`, nothing written; checked less than `maxAgeMs` ago (never less than `SHOPIFY_BILLING_MIN_GAP_MS`) → the stored answer; else fetch and write `billingStatus`, `billingPlan`, `billingCheckedAt`; on a change, `enforceSiteLimit` for the account of the connected site; fetch throws → `"unknown"`, stored answer untouched, error logged by name.
  - `export async function refreshStaleShopifyBilling(db: Db, now: Date, fetch?: FetchLike): Promise<{ checked: number; failed: number }>` — active installations not checked within `SHOPIFY_BILLING_STALE_MS`, bounded per run.
  - `export const SHOPIFY_PLAN_NEEDED_MESSAGE = "This store has no HUI plan yet. Choose a plan in Shopify, then Refresh this item.";`
- Produces (`entitlement.ts`):
  - `Entitlement.source` gains `"shopify"`.
  - `export async function getSiteEntitlement(db: Db, u: { id: string; email: string; emailVerified: boolean }, siteId: string): Promise<Entitlement>` — the site has a live Shopify connection whose installation has `billingStatus === "active"` → `{ source: "shopify", plan: "starter", status: "active", siteLimit: null, articlesPerSite: PLANS.starter.articlesPerSite, canManageBilling: false }`; otherwise `getAccountEntitlement(db, u)`. `getAccountEntitlement` itself is unchanged: a store's plan never raises the account.
  - `export async function shopifyWriteAllowed(db: Db, siteId: string): Promise<boolean>` — the connected store's `billingStatus` is `"active"`, or the site's owner is a verified beta user. A Stripe subscription alone is not enough (spec Open decision 3).
- Produces (changed behaviour):
  - `site-limit.ts` `enforceSiteLimit`: sites whose store's Shopify plan is active are left out of the count and are never paused for the limit; one that was paused for it is resumed.
  - `daily/entitlement.ts` `isSiteEntitled`: also true when the site's store has an active Shopify plan (same daily-enabled, not-paused conditions).
  - `apply.ts` (`applyItem`, `undoItem`) and `publish.ts` (`publishArticle`, `unpublishArticle`, `retryPublishMeta`): when the connector's platform is `"shopify"` and `shopifyWriteAllowed` is false → the item / article fails with `SHOPIFY_PLAN_NEEDED_MESSAGE`, non-transient, before any call to Shopify. Reads and proposals are not gated.
  - `prune.ts`: `pruneSiteData` also calls `refreshStaleShopifyBilling(db, now)`.

- [ ] **Step 1: Write failing tests**
  - `shopify-billing.test.ts` (Partner API on `fakeShopify`): `an active subscription is stored with its plan handle`; `no subscription is stored as none`; `a Partner API failure keeps the last known answer` (was active → still active; was none → still none; returns "unknown"); `a second check within the gap makes no request`; `the plan page URL uses the store handle and the app handle`; `no token in a thrown message`; `the stale sweep checks only installations older than six hours`.
  - `entitlement.test.ts`: `a store's plan covers only its own site` (another site of the same account without Stripe → `none`); `a site without a Shopify plan falls back to the account's Stripe plan`; `shopifyWriteAllowed is false for a Stripe-only account, true for a beta account`.
  - `site-limit.test.ts`: `a Shopify-billed site is not counted and not paused`; `a site paused for the limit resumes when its store's plan becomes active`.
  - `apply.test.ts`: `an unpaid store's approved item is not applied and Shopify is never called` (no request in `calls`, item `failed` with the plan copy); `it applies after the plan becomes active and the owner refreshes the item`.
  - `publish.test.ts`: `an article is not published to an unpaid store`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/billing tests/lib/queue/apply.test.ts tests/lib/articles/publish.test.ts` — Expected: new tests FAIL, old PASS.
- [ ] **Step 3: Implement.** `grep -rn "getAccountEntitlement" "src/app/(app)/sites"` afterwards: none left on a site-scoped page or action.
- [ ] **Step 4: Run** the same, then `pnpm typecheck && pnpm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(shopify): store plans billed by Shopify and per-site entitlement`

### Task 11: Plan page link, welcome link, plan in Settings

**Files:**
- Create: `src/app/api/shopify/billing/return/route.ts`
- Modify: `src/app/(app)/shopify/link/page.tsx`, `src/app/(app)/shopify/link/actions.ts`, `src/lib/connectors/connections.ts` (`ShopifySummary`), `src/components/site/connection-card.tsx`, `src/components/site/queue-item.tsx` (plan-needed state), the account billing page under `src/app/billing` or `src/app/(app)/account` (find where plans are shown)
- Test: `tests/app/shopify-billing-return.test.ts`, `tests/app/shopify-link.test.ts` (extend), `tests/components/connection-card.test.tsx` (extend)

**Interfaces:**
- Consumes: Task 10; Task 7 `linkOptions`.
- Produces:
  - `GET /api/shopify/billing/return` — the welcome link set on every plan. Reads only `shop`; `isShopDomain` false or no installation → 303 `/dashboard`. Otherwise `refreshShopifyBilling(db, shop, { maxAgeMs: 0 })`, then 303 to `/shopify/link?plan=checked`. `plan_handle` and `charge_id` are ignored. No session is read, nothing about the store is in the response, and the route sets no cookie.
  - `/shopify/link`: for a signed-in owner of the site already linked to the pass's store **or** (no pass) with `?plan=checked` → forwards to the Settings of the account's Shopify-connected site (the only one, else `/dashboard`). After a successful link, when `shopifyWriteAllowed` is false, the page shows `Last step: choose your HUI plan. Shopify adds it to your Shopify bill.` with the link button `Choose a plan in Shopify` (`planSelectionUrl`, `target="_top"`).
  - `ShopifySummary` gains `plan: { status: "active" | "none"; handle: string | null; manageUrl: string | null }`. Opening Settings calls `refreshShopifyBilling` with `maxAgeMs: SHOPIFY_BILLING_STALE_MS`.
  - Connection card: active → `Plan: <handle>, billed by Shopify` and the link `Change plan in Shopify`; none → `No HUI plan on this store yet. HUI can't change this store until you choose one.` and `Choose a plan in Shopify`. No price, no Stripe link, no upgrade button of HUI's own on a Shopify-connected site.
  - Billing page: sites billed through Shopify are listed as `Billed by Shopify` with the same link, outside the Stripe plan's site count.
  - Queue item: a `failed` item whose error is `SHOPIFY_PLAN_NEEDED_MESSAGE` shows the plan link beside Refresh.

- [ ] **Step 1: Write failing tests**: `the welcome link trusts no parameter` (unknown `shop` → dashboard, no Partner request; a known shop with `plan_handle=agency` and no real subscription → stored `none`); `the welcome link re-checks the plan and redirects without a session`; `after linking, a store without a plan sees the choose-a-plan step`; `a store with a plan goes straight to the site`; `the card shows the plan and the change link, and no Stripe link`; `the card shows the choose-a-plan line when there is none`.
- [ ] **Step 2: Run** `pnpm vitest run tests/app/shopify-billing-return.test.ts tests/app/shopify-link.test.ts tests/components/connection-card.test.tsx` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same plus `pnpm typecheck && pnpm lint` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(shopify): choose and change the store's plan in Shopify`

### Task 12: Webhooks — uninstall, plan changes and privacy topics

**Files:**
- Create: `src/lib/connectors/shopify-webhooks.ts`, `src/app/api/shopify/webhooks/route.ts`
- Test: `tests/lib/connectors/shopify-webhooks.test.ts`, `tests/app/api/shopify-webhooks.test.ts`

**Interfaces:**
- Consumes: Task 3 `verifyWebhookHmac`, `shopifyApp`, `isShopDomain`; Task 7 `markUninstalled`; Task 10 `refreshShopifyBilling`; `shopifyWebhookEvents`, `shopifyInstallations`, `connections`, `changeItems`. Model the route on `src/app/api/stripe/webhook/route.ts` (raw `await req.text()`, 500 on a handler error so Shopify retries, errors logged by name).
- Produces:
  - `export const SHOPIFY_TOPICS = ["app/uninstalled", "app_subscriptions/update", "customers/data_request", "customers/redact", "shop/redact"] as const; export type ShopifyTopic = (typeof SHOPIFY_TOPICS)[number];`
  - `export interface ShopifyDelivery { id: string; topic: string; shop: string; triggeredAt: Date | null }`
  - `export async function handleShopifyWebhook(db: Db, d: ShopifyDelivery, fetch?: FetchLike): Promise<"handled" | "duplicate" | "ignored">` — insert the delivery id (`onConflictDoNothing`; no row inserted → `"duplicate"`); unknown topic → `"ignored"`; then by topic:
    - `app/uninstalled`: the installation for `d.shop`; none, already `uninstalled`, or `d.triggeredAt !== null && d.triggeredAt < installation.installedAt` → `"ignored"`; else `markUninstalled(db, d.shop, now)`.
    - `app_subscriptions/update`: `refreshShopifyBilling(db, d.shop, { maxAgeMs: 0 })`; the result does not change the answer (`"handled"` even when the Partner API is down: the daily sweep catches up).
    - `customers/data_request`, `customers/redact`: nothing stored, nothing deleted → `"handled"`.
    - `shop/redact`: when the installation for `d.shop` is not `active`: delete the `change_items` with `mode = 'shopify'` of every site whose connection has that `shopDomain`, those connection rows, then the installation row. An `active` installation (the store was reinstalled) is left alone.
    - The payload is never read or stored by any branch.
  - `POST /api/shopify/webhooks`: app not configured → 500; `verifyWebhookHmac(body, header, secret)` false → **401**; missing/invalid `X-Shopify-Webhook-Id`, `X-Shopify-Topic` or `X-Shopify-Shop-Domain` (`isShopDomain`) → 400; handler throws → 500; otherwise 200 `{ received: true }`. Logs `topic` and `shop` only.

- [ ] **Step 1: Write failing tests**
  - `shopify-webhooks.test.ts`: `uninstall wipes tokens and disconnects` (installation `uninstalled`, empty `accessEnc`, null `refreshEnc`, plan none; connection `disconnected`, `autoTypes` `[]`, `lastError` is `UNINSTALLED_MESSAGE`); `uninstall of a store never linked to a site still wipes its tokens`; `duplicate delivery is acknowledged once`; `a delivery older than the installation is ignored`; `uninstall for an unknown shop is ignored`; `after an uninstall, applyItem fails the approved item with the not-connected copy and Shopify is never called`; `a plan-update delivery re-checks the plan and trusts nothing in the payload`; `customer topics change nothing`; `shop/redact deletes the uninstalled installation, its connection and shopify items, keeps the site, its manual items and its articles`; `shop/redact leaves a reinstalled store alone`.
  - `tests/app/api/shopify-webhooks.test.ts` (route): `bad signature is 401 and changes nothing`; `a valid uninstall is 200`; `a body signed for different bytes is 401` (same JSON re-serialised); `a missing delivery id is 400`; `a handler error is 500`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/connectors/shopify-webhooks.test.ts tests/app/api/shopify-webhooks.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(shopify): uninstall, plan-change and privacy webhooks`

### Task 13: Publish and unpublish blog articles

**Files:**
- Modify: `src/lib/connectors/shopify.ts`, `src/lib/connectors/types.ts` (doc comments only: the post methods now serve Shopify articles), `src/lib/articles/publish.ts` (hidden-article note), `src/lib/connectors/platform-copy.ts`, `src/components/site/article-category-picker.tsx` and `src/components/site/article-review.tsx` (label), `src/lib/dashboard/article.ts`
- Test: `tests/lib/connectors/shopify-posts.test.ts`, `tests/lib/articles/publish.test.ts` (extend), `tests/components/article-review.test.tsx` (extend)

**Interfaces:**
- Consumes: the existing optional `Connector` methods and `NewPost`; Task 2's platform-neutral `publishArticle` / `unpublishArticle` / `retryPublishMeta`; `escapeHtml` (`content.ts`).
- Produces (inside `shopifyConnector`, same signatures as the interface):
  - `categoryOptions(): Promise<{ id: number; name: string }[]>` — `blogs(first: 50, sortKey: ID) { nodes { id title } }` → `{ id: gidTail(id), name: title }`.
  - `createPost(input: NewPost): Promise<{ id: number; link: string; status?: string }>` — blog = `input.categoryId` or the first blog by id (no blog at all → non-transient `ConnectorError` `This store has no blog yet. Add one in Shopify under Content → Blog posts.`); `articleCreate(article: { blogId, title, body: input.html, handle: input.slug, summary: "<p>" + escapeHtml(input.excerpt) + "</p>", author: { name: conn.shopName }, isPublished: input.status === "publish" })`; returns `id: gidTail(article.id)`, `link: https://<primaryHost>/blogs/<blog.handle>/<article.handle>`, `status: "publish" | "draft"`.
  - `findPostBySlug(slug)` — `articles(first: 10, query: "handle:<slug>") { nodes { id handle title createdAt blog { handle } } }`, exact handle matches only, `dateGmt` from `createdAt`.
  - `postStatus(id)` — `article(id:) { isPublished }` → `"publish"`, `"draft"`, or `null` when the article no longer exists.
  - `trashPost(id)` — article missing → `"gone"`; else `articleUpdate(id:, article: { isPublished: false, handle: "<handle>-removed-<id>", redirectNewHandle: false })` → `"trashed"`. Never `articleDelete`.
  - `supports("meta_description", { objectType: "article", … })` is already true (Task 5), so `publish.ts`'s `writeMeta` sets `global.description_tag` with no new code.
- Produces (`publish.ts` / copy): after a Shopify publish with status `draft`, `publishNote` = `publishCopy("shopify").hidden` = `Saved as a hidden blog post. Find it in Shopify under Content → Blog posts.`; after a Shopify unpublish, `publishNote` = `Hidden in Shopify. The hidden copy stays under Content → Blog posts; delete it there if you don't want it.` The existing WordPress notes are unchanged.
- Produces (UI): the category picker's label is `Blog` and its empty option `Your store's first blog` when `view.platform === "shopify"`; "Unpublish" help text says it hides the post.

- [ ] **Step 1: Write failing tests**
  - `shopify-posts.test.ts`: `lists the store's blogs for the picker`; `creates a hidden article in the chosen blog and returns its storefront link`; `uses the first blog when none is chosen`; `a store without a blog is refused with copy`; `finds an article by exact handle only`; `postStatus is null for a deleted article`; `unpublish hides the article and frees its handle, and never deletes` (no `articleDelete` in `calls`); `unpublish of a deleted article is gone`.
  - `publish.test.ts` with the Shopify connector on `fakeShopify`: `publishes as a hidden article and sets the meta description metafield`; `a retry adopts the article the first attempt created` (one `articleCreate` in `calls`); `article created but meta failed stays published with the partial note, and Retry writes only the metafield`; `unpublish returns the article to ready with the hidden-copy note`; `a 13-digit article id survives the round trip to the database`.
  - `article-review.test.tsx`: `a Shopify site shows the Blog picker and Approve`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/connectors/shopify-posts.test.ts tests/lib/articles/publish.test.ts tests/components/article-review.test.tsx` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same, then `pnpm typecheck && pnpm lint && pnpm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(shopify): publish articles to the store's blog and unpublish`

### Task 14: Read a password-protected storefront

Development stores always show a storefront password page, so without this HUI finds no pages on the test store or on a reviewer's store. Uses what Task 9 Step 7 recorded; spec Open decision 5 at its recommended default (if the store's `robots.txt` shuts HUI out, stop and ask Edmond before working around it).

**Files:**
- Create: `src/lib/crawl/storefront-password.ts`, `src/components/site/storefront-password-form.tsx`
- Modify: `src/lib/crawl/crawler.ts` (`CrawlOptions`), the task(s) that start a site's crawl (find the callers of `crawlSite`), `src/app/(app)/sites/[siteId]/settings/actions.ts`, `src/components/site/connection-card.tsx`
- Test: `tests/lib/crawl/storefront-password.test.ts`, `tests/lib/crawl/crawler.test.ts` (extend), `tests/app/settings-actions.test.ts` (extend), `tests/components/connection-card.test.tsx` (extend)

**Interfaces:**
- Consumes: Task 1 `siteSettings.storefrontPasswordEnc`, `SECRET_CONTEXT.storefrontPassword`; `safeFetch`.
- Produces (`storefront-password.ts`):
  - `export const STOREFRONT_LOCKED_MESSAGE = "This store's storefront is behind a password. Enter the storefront password (Shopify admin → Online Store → Preferences) so HUI can read your pages.";`
  - `export function isStorefrontGate(finalUrl: string): boolean` — the crawl's start URL ended on the store's `/password` path.
  - `export async function unlockStorefront(origin: string, password: string, fetch?: FetchLike): Promise<{ ok: true; cookie: string } | { ok: false; reason: "wrong_password" | "not_protected" | "error" }>` — submits the password form as recorded in Task 9; returns the `Cookie` header value to send. The password is never logged or put in an error.
- Produces (`crawler.ts`): `CrawlOptions.sameOriginHeaders?: Record<string, string>` — sent on requests to the start URL's own host only, never to another host and never across a redirect that leaves it.
- Produces (crawl callers): for a site with a Shopify connection, a start URL that lands on the gate → with a stored password, `unlockStorefront` once and crawl with the cookie; without one, or `wrong_password` → the run records `STOREFRONT_LOCKED_MESSAGE` as its notice in the place a failed crawl's reason is shown today, and writes no findings. Sites without a Shopify connection are untouched.
- Produces (action): `export async function saveStorefrontPassword(siteId: string, _prev: { error?: string; saved?: boolean }, formData: FormData): Promise<{ error?: string; saved?: boolean }>` — owner checks as the other Settings actions; only for a site with a Shopify connection; ≤ 200 chars; `unlockStorefront` must succeed (`wrong_password` → `That password didn't open the storefront.`), then store encrypted. An empty value clears it. The value is never returned to the client; the card shows `Storefront password saved` or the field.

- [ ] **Step 1: Write failing tests**: `detects the password gate`; `unlocks with the right password and returns the cookie`; `a wrong password is reported and nothing is stored`; `the cookie is sent to the store's host and not to another host`; `a crawl of a locked store without a password records the locked notice and no findings`; `a crawl with the stored password reads the pages`; `the saved password never reaches the client`; `a site without a Shopify connection cannot save one`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/crawl tests/app/settings-actions.test.ts tests/components/connection-card.test.tsx` — Expected: new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same plus `pnpm typecheck && pnpm lint && pnpm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(shopify): read a password-protected storefront`

### Task 15: Release, development-store test, allowlist enforcement (controller + Edmond)

**Files:**
- Create: `shopify/shopify.app.toml`
- Modify: `docs/runbook-deploy.md` ("Plan 11 (Shopify)" section)

**Interfaces:**
- `shopify/shopify.app.toml` (config only, no app code; it must reproduce `v1-setup` plus the webhook subscriptions): `name = "HUI"`, `client_id` (app `460680069121`), `handle`, `application_url = "https://huiformula.com/api/shopify/install"`, `embedded = false`, `[access_scopes] scopes = "write_products,write_content,write_files"`, `[auth] redirect_urls = ["https://huiformula.com/api/shopify/callback"]`, `[webhooks] api_version = "2026-10"`, one `[[webhooks.subscriptions]]` with `topics = ["app/uninstalled", "app_subscriptions/update"]`, `compliance_topics = ["customers/data_request", "customers/redact", "shop/redact"]`, `uri = "https://huiformula.com/api/shopify/webhooks"`. Confirm each key against the current "App configuration" reference before releasing. The client secret is never in this file. The IP allowlist, listing and plans are not in this file.

- [ ] **Step 1:** Write the runbook section: migration number; every env var from Task 1 and where its value comes from (Partner API client with "Manage apps"; app handle; Partner org id `5401113`; the app's Partner API id); `shopify app deploy` from `shopify/`; deploy order (migration → worker → web); how install, link, plan, disconnect and uninstall work; the allowlist (networks, country, how to test and enforce, what a 403 means, re-probe when a host or region changes); the test protocol below.
- [ ] **Step 2 (Edmond's OK):** deploy the worker, then the web app; release the app configuration with Shopify CLI. In the Partner Dashboard listing form choose Shopify App Pricing and create the plan(s) per spec Open decision 2, each with the welcome link `https://huiformula.com/api/shopify/billing/return` and "Free for partners and developers" ticked. Put the Partner API values in Vercel and Trigger.dev.
- [ ] **Step 3 (Edmond):** in the development store's admin create four test objects: a test product "HUI connector test" (one image without alt, a description with two headed sections and one broken internal link), a test collection, a test page, and a test blog article. Save the storefront password in HUI Settings and run the site's check.
- [ ] **Step 4: Plan.** Before choosing a plan: approve one item → it fails with the plan copy and nothing is written. Choose the plan on Shopify's page → back in HUI the card shows it within a minute → Refresh the item → applied.
- [ ] **Step 5:** On the test objects only: for each supported type on each object type, approve → verify in Shopify admin and on the storefront → Undo → verify restored. One stale case per object type (edit in Shopify admin after the proposal, then approve → "Changed on your site", nothing written). Auto switches stay off. Record whether Shopify kept an HTML comment placed in a test body (closes the spec's Open decision 10). Record results in the runbook.
- [ ] **Step 6:** Write one article, approve it → hidden blog post in Shopify with the meta description set; switch the site to publish, approve another → live; Unpublish → hidden, handle renamed, article back to ready in HUI.
- [ ] **Step 7:** Remove the app in Shopify admin → Settings shows "HUI was removed from this Shopify store." within a minute, the plan shows none, and an approved item fails with the not-connected copy. Install again from the Dev Dashboard → OAuth runs, the site reconnects, the plan must be chosen again.
- [ ] **Step 8 (Edmond): Enforce the allowlist.** Dev Dashboard → IP allowlist → Run test once more (traffic from Steps 3–7, both hosts) → all of HUI's addresses pass → turn on **Enforce IP allowlist** → Save. Then: one check from Settings (Vercel) and one worker run (Trigger.dev) still succeed; a request from outside the list gets 403 (use Shopify's own instruction for this check with a throwaway token from the development store, printed nowhere; if that isn't practical, record that the outside check was skipped). Enforcement stays on from here.
- [ ] **Step 9: Commit** `docs: Plan 11 runbook and Shopify app configuration`

### Task 16: App Store listing, review submission, Snack Plushies (Edmond + controller)

No application code. The controller drafts; Edmond decides wording and presses Submit. Re-read the App Store requirements page first.

**Files:**
- Create: `docs/shopify/app-store-listing.md` (listing text and reviewer instructions, kept in the repo so changes are reviewed)
- Modify: `docs/runbook-deploy.md` (review log: dates, reviewer feedback, what changed)

- [ ] **Step 1: Requirements pass.** Run Shopify's AI self-review from the Shopify AI Toolkit against the repo ("Review my app against the Shopify App Store requirements") and go through sections 1–4 of the requirements page by hand. Fix or answer every finding. Check in particular: 1.2 (no Stripe link on a Shopify site), 2.3.1–2.3.4 (install flow), 3.1.1–3.2 (TLS, expiring tokens, scopes), `frame-ancestors`, the compliance webhooks answering 200 and 401, no API deprecated within 90 days.
- [ ] **Step 2: Listing draft** in `app-store-listing.md`: name (spec Open decision 6), 100-character introduction, app details, feature list, category and tags, languages (English), pricing section text including "AI work runs on your own AI provider key; your provider bills that usage", privacy and terms URLs, support email. Nothing from the Snack Plushies case study; no statistics, guarantees, testimonials, links or prices outside the pricing section; nothing about the done-for-you service or agencies (1.1.14).
- [ ] **Step 3: Media (Edmond):** icon; feature image or 2–3 minute video (1600×900); 3–6 screenshots at 1600×900 of the real UI on the development store, no browser chrome, no personal data, each different; alt text for each.
- [ ] **Step 4: Reviewer material:** a HUI test account (email and password, email already verified, no 2FA) carrying an AI key with a low monthly cap (spec Open decision 4); testing instructions in numbered steps: install, sign in with the test account, link, choose the free-to-test plan, save the storefront password, run the check, approve a fix, see it in Shopify admin, undo, publish and unpublish an article, uninstall; an English screencast of exactly those steps on the development store. Confirm the account works from a clean browser the day of submission, and note in the runbook that it must keep working after publication.
- [ ] **Step 5 (Edmond):** set the emergency developer contact and the app submission email in the Partner Dashboard; add `noreply@shopify.com` to allowed senders. Confirm the registration fee is paid and public distribution is active.
- [ ] **Step 6 (Edmond):** on the Shopify App Store review page, clear every automated check (immediate authentication after install, redirect to UI after install, uninstall and reinstall, compliance webhooks, listing checks), confirm the IP allowlist is enforced, then **Submit**. Only one new app may be in review at a time.
- [ ] **Step 7: Review rounds.** Shopify's documentation gives no review duration. Answer each email at the submission address; log each round in the runbook. A request for an embedded page is the trigger for spec Open decision 1's fallback: stop, tell Edmond, and plan it as its own task. Do not resubmit with known issues (repeated failed rounds put the app in a cooldown).
- [ ] **Step 8 (after approval):** set `SHOPIFY_APP_LISTING_URL` in Vercel. Edmond installs HUI on Snack Plushies (`cleanpetusa.myshopify.com`) from the listing, links it to its existing HUI site, takes the private plan, creates four test objects there, and repeats Task 15 Steps 5–6 on those objects only; then deletes them by hand. Deal with the unused custom-distribution app per spec Open decision 7.
- [ ] **Step 9: Commit** `docs: Shopify App Store listing and review log`

## Not in this plan

- An embedded app home (App Bridge, session tokens, token exchange) and "Built for Shopify". Planned only if Edmond chooses it or review demands it (spec Open decision 1).
- Pro and Agency tiers, usage charges or one-time charges through Shopify (spec Open decisions 2 and 3).
- Building findings for Shopify stores from the Admin API instead of the crawl.
