# HUI — Shopify connector (public App Store app) — Design

Status: **draft, awaiting Edmond's approval** (first draft 2026-12-15, revised 2026-12-16 for a public app). Lifts the "Shopify on hold" decision of 2026-12-13. Extends `2026-12-13-hui-dashboard-queue-connectors-design.md` (§Constraints "Shopify reality", §4 Review queue, §5 Connectors and URL → object mapping, §6 Articles) and `2026-12-15-article-writer-interview-design.md` (publish / unpublish). Where this document is silent, those govern; where it disagrees with the 2026-12-13 spec about Shopify distribution, this document wins. Implementation plan: `docs/superpowers/plans/2026-12-15-hui-plan-11-shopify-connector.md`.

> **Billing amended 2026-12-16:** Shopify plans are now HUI account plans (Starter / Pro / Agency at website prices; one plan per account). `2026-12-16-shopify-plan-sync-design.md` supersedes §3 Billing, the entitlement lines of §9, and Open decisions 2 and 3 below.

## Revision 2026-12-16: public app

Edmond decided on 2026-12-15 that HUI's Shopify integration is a **public app** distributed through the Shopify App Store. The single-store custom-distribution route is abandoned. What changed, and why:

| Was (2026-12-15 draft) | Now | Why |
|---|---|---|
| Custom-distribution app, one store (Snack Plushies) | Public app "HUI" in the new Partner organisation "Hui Formula" | Edmond's decision. One app for every merchant, no second registration later. |
| Owner types the store address in HUI Settings and HUI starts OAuth | Install always starts from Shopify (App Store listing, or the Dev Dashboard for a development store). HUI never asks for a store address. After OAuth the owner links the store to a HUI site | App Store requirement 2.3.1 forbids asking for a myshopify.com address, and 2.3.2 requires OAuth before any UI |
| Tokens stored on the site's connection | Tokens stored per store in a new installation record; a site's connection points at it | OAuth now finishes before HUI knows which account or site the store belongs to |
| Access gate: HUI's own paid plan or beta list | The store's plan is billed by Shopify (Shopify App Pricing); HUI's Stripe plans do not cover a Shopify-connected store | Requirement 1.2: an App Store app must take all its charges through Shopify |
| First test on Snack Plushies | First test on a Shopify **development store** in the Hui Formula organisation; Snack Plushies after App Store approval | A public app that is not yet approved can only be installed on development stores |
| IP allowlist was an open question | Measured and decided (see Design §4) | Edmond ran a real probe on 2026-12-16 |
| Pre-flight: one real API call before any code | The first real call happens right after the install routes exist (plan Task 9) | A token needs the OAuth flow, which needs the code |
| Not in scope: listing, review | In scope: App Store listing, reviewer test account, submission | A public app is not installable on real stores until it is approved |
| Not needed | HUI can read a password-protected storefront when the owner gives the storefront password | Development stores are always password protected, and HUI's proposals come from crawling the storefront |

Unchanged: typed changes through the review queue, stale check, read-back, undo, URL → object mapping, article publish and unpublish, expiring tokens with refresh, HMAC checks, the platform-neutral queue seam, the scopes.

## Intent and why

HUI should work on Shopify stores the way it works on WordPress sites: connect the store once, then approve a fix and HUI applies it, checks it and can undo it; approve an article and HUI posts it to the store's blog. Edmond wants this as a product any Shopify merchant can install, not a one-off for his own store. Snack Plushies (`cleanpetusa.myshopify.com`, Basic plan) is HUI's own case study and becomes the first real store once the app is approved; until then it stays in manual mode.

## Goals

1. A merchant installs HUI from Shopify, approves its permissions, and lands in HUI, where they sign in (or sign up) and link the store to one HUI site. Tokens are encrypted at rest.
2. Apply typed changes through the existing review queue to products, collections, pages and blog articles: SEO title, meta description, body sections, image alt text. Each one is read, applied, read back and undoable, with the stale check.
3. Map crawled URLs to Shopify objects by handle, so a finding on a URL becomes an item on the right object.
4. Publish articles from the article writer as Shopify blog articles (hidden when the site publishes as draft), and unpublish them.
5. Handle uninstall, reinstall and Shopify's mandatory privacy webhooks.
6. Charge for a Shopify-connected store through Shopify, and gate one-click changes on that plan.
7. Pass Shopify App Store review: listing, reviewer instructions and test account, IP allowlist enforced, security requirements met.

## Non-goals

- An **embedded** app (HUI rendered inside Shopify admin with App Bridge and session tokens), and the "Built for Shopify" badge, which requires it. See Open decision 1 and "If review asks for an embedded app" below.
- Theme edits of any kind: theme files, Liquid, robots.txt.liquid, theme JSON-LD, theme settings.
- Change types the theme or Shopify itself controls: `canonical`, `noindex`, `schema_jsonld`, `robots_txt`, `llms_txt`, `seo_template`. These stay manual on Shopify.
- `redirect` and `slug_change` (Shopify URL redirects need a further scope), `excerpt`, `post_terms`, `site_tagline`. Manual or not proposed on Shopify this round.
- Alt text of a collection's image and an article's featured image (manual this round). Product media images and images inside body HTML are in scope.
- Prices, inventory, variants, orders, customers, discounts, blog comments. HUI asks for no scope that reaches orders or customers and never reads a comment.
- Sales or analytics data from Shopify (the case study's sales numbers keep coming from its own ShopifyQL read, outside HUI).
- Translations and Shopify Markets content. HUI edits the default-language content only.
- Usage-based Shopify charges, and mirroring HUI's Pro and Agency tiers inside Shopify (Open decisions 2 and 3).
- More than one HUI site per store, or one site linked to more than one store.

## Anti-goals (binding)

- A change goes live in the store without approval while that type's auto switch is off. All auto switches stay off by default for Shopify too.
- An access token, refresh token, client secret, Partner API token, OAuth code, storefront password or webhook body appears in a log, error, run row, client payload or URL HUI keeps.
- HUI acts on an install request, OAuth callback or webhook whose HMAC it did not verify.
- A store is linked to an account that did not just come from that store's Shopify admin (the link needs proof from a verified Shopify request in the same browser).
- An apply overwrites an edit the owner made in Shopify admin after the proposal (stale check), or a change that cannot be undone.
- HUI deletes store content. Unpublish hides an article; it never deletes one.
- HUI stores customer personal data from Shopify. It requests no customer or order scope and reads no customer, order or comment object.
- HUI charges for the Shopify app outside Shopify, or shows the store a way around Shopify's billing.
- The listing or the app shown to Shopify merchants promotes HUI's done-for-you service or connects merchants to an agency (requirement 1.1.14), or carries statistics, guarantees, testimonials or prices outside the pricing section (requirements 4.2, 4.3).

## Shopify reality (checked against shopify.dev on 2026-12-15 and 2026-12-16)

These replace the "Shopify reality" paragraph of the 2026-12-13 spec.

- **API:** GraphQL Admin API, version **`2026-10`** (latest stable; `2027-01` is a release candidate). New public apps must use GraphQL only (requirement 2.2.4). An app cannot be submitted while it uses an API that is deprecated within 90 days.
- **Embedding is not required to be listed.** The App Store requirements speak of embedded apps conditionally ("your embedded app must…", "use Shopify App Bridge, if your app is embedded"), the security guide gives a separate rule for "standalone apps" (`frame-ancestors 'none'`), and the authentication guide documents the authorization code grant for "standalone apps, running outside the Shopify admin". Embedding **is** required for the optional "Built for Shopify" badge. Shopify's reviewers may still reject at their discretion.
- **Install must start from Shopify (2.3.1).** "Your app must not request the manual entry of a myshopify.com URL or a shop's domain during the installation or configuration flow." After the merchant clicks Install, Shopify opens the app's App URL with `shop`, `timestamp` and `hmac`. The app must go to OAuth immediately, before any UI (2.3.2), land the merchant in its UI afterwards (2.3.3), and do the same again on a reinstall (2.3.4). Shopify checks these automatically before submission.
- **Standalone apps get their token with the OAuth authorization code grant.** The callback must verify the `hmac` (HMAC-SHA256 of the sorted query string with the client secret), the `state` nonce, and that `shop` matches `^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$`. With scopes declared in the app configuration Shopify uses "managed installation" (it asks the merchant for the permissions itself at install). The documentation describes that for embedded apps; for a standalone app HUI's code is the same either way: with no working token it runs the authorize redirect and receives a code. Whether the merchant sees the prompt at install or at authorize is recorded at the first development-store install.
- **Expiring tokens are mandatory** (3.1.2; public apps since 2026-04-01). The access token lasts **1 hour**, the refresh token **90 days**, and each refresh returns a new pair. Shopify keeps one current offline token per app and store: acquiring a new one retires the older one.
- **IP allowlist is mandatory for public apps.** Since 2026-11-20 a public app without one is delisted and blocked from new installs; on 2027-01-15 Shopify uninstalls such apps. Shopify checks the source IP of every Admin API request and answers 403 outside the list. The list is set in the Dev Dashboard (app → Settings → IP allowlist), not in `shopify.app.toml`, takes IP ranges and/or up to 10 networks (ASNs) limited to up to 10 countries, has a "Test against recent traffic" check over the last 30 days, and a separate "Enforce" switch. It does not apply to the OAuth token endpoint or the Partner API.
- **Billing (1.2).** "Apps that use off-platform billing cannot be distributed through the Shopify App store, unless you've been notified otherwise by Shopify." Charges go through **Shopify App Pricing** (the default for new public apps: plans are set in the listing form in the Partner Dashboard, Shopify hosts the plan page and bills the merchant) or the older Billing API (now "legacy"). Plan changes must work without contacting support (1.2.3). App Pricing allows up to 8 public plans, any number of private plans (offered to stores Edmond names), monthly and yearly prices in USD, free trials, and a per-plan "welcome link" Shopify sends the merchant to after approval (for an app without an embedded home this is a full URL, with `plan_handle` and `shop` added). Whether a store is paying is read from the **Partner API** `activeSubscription(appId, shopId)`; Shopify says not to gate access on the URL parameters, the Admin API or the `app_subscriptions/update` webhook (the webhook is only a hint to re-check). Revenue share is 0% on the first USD 1,000,000 of lifetime revenue, then 15%, plus a 2.9% processing fee. App Store registration is a one-time USD 19 per Partner account.
- **Webhooks** are signed with `X-Shopify-Hmac-Sha256` (base64 HMAC-SHA256 of the raw body with the client secret). An invalid signature must get **401**. Every App Store app must subscribe to `customers/data_request`, `customers/redact` and `shop/redact` in its configuration and answer them; an app that does not is rejected.
- **Protected customer data:** level 0 ("no customer data") needs no request and no review. Customer data sits behind customer, order, draft order, fulfilment, abandoned checkout and store comment objects. `write_products`, `write_content` and `write_files` reach none of them except blog **comments** (under content), which HUI never queries.
- **Security checked at review:** valid TLS, protection against the OWASP Top 10, no open network ports, secure token generation, and a `Content-Security-Policy: frame-ancestors` header on every HTML route (`'none'` for a standalone app; HUI already sends this site-wide in `next.config.ts`).
- **Review:** statuses are Draft → Submitted → (Paused | Reviewed) → Published. Submission needs a demo screencast (English or subtitled), testing instructions, and test credentials that work without 2FA, OTP or SSO and keep working after publication (4.5.3–4.5.5), plus an emergency developer contact (4.5.6). Only one new app per Partner may be in review at a time. **Shopify's documentation gives no review duration**; the "months" in the 2026-12-13 spec is hearsay and unconfirmed. Plan for several rounds of feedback.
- **Development stores are always password protected** and the password page cannot be removed. They can use any plan of an app from the same Partner organisation at no charge; stores of other partners (including Shopify's reviewers) can use a paid plan free only if the plan is marked "Free for partners and developers".
- **SEO fields:** the search listing title and description of a product, collection, page, blog or article are the metafields `global.title_tag` and `global.description_tag` (type `single_line_text_field`). `Page` and `Article` have no `seo` field in the Admin API; the metafields are the one route that works for all four object types.
- **Rate limits** are by calculated query cost: each response carries `extensions.cost.throttleStatus { maximumAvailable, currentlyAvailable, restoreRate }`; an over-budget request returns an error with `extensions.code: "THROTTLED"`.
- **No trash for articles.** `articleDelete` is permanent. An article is hidden with `isPublished: false`.

Sources: `shopify.dev/docs/apps/launch/shopify-app-store/app-store-requirements`, `…/apps/launch/app-store-review/{review-process,pass-app-review,submit-app-for-review}`, `…/apps/launch/billing` and `…/billing/shopify-app-pricing`, `…/apps/launch/distribution/revenue-share`, `…/apps/build/dev-dashboard/ip-allowlist`, `…/apps/build/security/app-store-requirements`, `…/apps/build/security/app-server/set-up-iframe-protection`, `…/apps/build/authentication-authorization/{authenticate-standalone-apps,access-tokens}`, `…/apps/build/compliance/privacy-law-compliance`, `…/apps/launch/protected-customer-data`, `…/apps/build/stores/development-stores`, `…/apps/launch/built-for-shopify/requirements`.

## Design

### 1. The app

One Shopify app, **public distribution, not embedded**, owned by the Partner organisation **Hui Formula** (Partner org id `5401113`, Dev Dashboard org id `255135993`). The app is "HUI", Dev Dashboard app id `460680069121`, configuration version `v1-setup` (set by hand on 2026-12-15). Public distribution becomes active once Edmond has paid the one-time App Store registration fee.

- **Scopes (minimum):** `write_products` (products and collections: SEO metafields, `descriptionHtml`), `write_content` (pages, blogs, articles), `write_files` (alt text of product media through `fileUpdate`). A `write_*` scope includes its read scope. Nothing else; reviewers may ask why each is needed (3.2).
- **App URL:** `https://huiformula.com/api/shopify/install`. **Redirect URL:** `https://huiformula.com/api/shopify/callback`. **Webhooks** (API `2026-10`): `https://huiformula.com/api/shopify/webhooks` for `app/uninstalled`, `app_subscriptions/update` and the three privacy topics. **Privacy:** `https://huiformula.com/privacy`. **Terms:** `https://huiformula.com/terms`.
- **Configuration in the repo:** `shopify/shopify.app.toml` mirrors the above (`embedded = false`) and is released with Shopify CLI. The IP allowlist, the listing and the pricing plans are **not** in that file: the allowlist lives in the Dev Dashboard, the listing and plans in the Partner Dashboard.
- **Secrets** (web and worker): `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`. Plain settings: `SHOPIFY_APP_HANDLE` (startup check only), `SHOPIFY_APP_LISTING_URL` (empty until the listing exists).
- **A second app also named HUI** (custom distribution, app id `460675612673`) exists in the same organisation from the abandoned route. It is unused and holds no install. See Open decision 7.

**Why standalone and not embedded.** HUI is a full dashboard at huiformula.com with its own accounts, and it serves WordPress and manual sites too. A standalone app reuses the OAuth work already designed, keeps HUI's session cookie first-party, and keeps the site-wide `frame-ancestors 'none'`. An embedded app would add App Bridge, session-token verification on every embedded request, token exchange, a per-store `frame-ancestors` header and a second sign-in path, for a page that would mostly say "Open HUI". Shopify's written requirements allow a standalone app; they do not allow asking for a store address or billing outside Shopify, and those two are what this revision fixes.

**If review asks for an embedded app** (not built now): the smallest answer is one embedded page (`/shopify/app`, `embedded = true`) that loads `app-bridge.js`, proves the session with `shopify.idToken()` (a JWT signed with the client secret), shows the store's connection and plan and the count of fixes waiting, and opens HUI in a new tab. Token acquisition would move from the authorization code grant to token exchange; everything after "HUI has a token" stays as designed here. This is also the first step towards "Built for Shopify".

### 2. Installing and linking a store

Install starts in Shopify: the App Store listing's Install button, or for a development store the Dev Dashboard (app → Installs → Install app). HUI's Settings never asks for a store address; for a site without a connection it shows "Install HUI from the Shopify App Store" with a link to the listing.

1. **Shopify opens the App URL** `/api/shopify/install?shop=…&timestamp=…&hmac=…`. HUI verifies the HMAC and the shop pattern (else 400). No sign-in is asked for here.
   - Store not installed in HUI's records, or its token no longer works: HUI seals a state cookie (shop, nonce, 10-minute expiry) and redirects to `https://<shop>/admin/oauth/authorize`. Nothing is shown before this (2.3.2, 2.3.4).
   - Store installed and its token works (the merchant opened HUI from Apps in Shopify admin): HUI skips OAuth, so it does not rotate a token a worker may be using.
2. **`/api/shopify/callback`** verifies, in order: the HMAC, the timestamp and the shop pattern; then the state cookie and nonce; then that the shop equals the shop in the state. (The HMAC comes first per the global constraint "HMAC before anything else"; an earlier draft listed state first.) Only then it exchanges the code (with `expiring=1`), checks the granted scopes cover the three it needs, asks the store who it is (`shop { id name myshopifyDomain primaryDomain { host } }`) and stores the **installation**: store address, name, primary domain, both tokens encrypted (`encryptSecret`, each with its own context), both expiry times.
3. Both routes then set a short-lived sealed **store pass** cookie (shop, install time, 60 minutes) and redirect to **`/shopify/link`**, HUI's UI (2.3.3). The pass is the only thing that lets an account link that store: it exists only in a browser that just arrived from a request Shopify signed.
4. **`/shopify/link`** needs a HUI sign-in; a signed-out merchant goes to sign-in / sign-up and comes back. It shows the store's name and offers: a site this account owns whose domain is the store's primary domain or myshopify domain, or "Add `<primary domain>` to HUI" (creates the site the normal way). A store already linked to this account goes straight to that site. A store linked to another account is refused: "This store is already connected to another HUI account."
5. Linking creates the site's Shopify connection (pointing at the installation), then sends the owner to choose a plan in Shopify if the store has none (§3), else to the site.

**Disconnect** in Settings unlinks the site from the store. It does not uninstall the app or stop the Shopify charge; the card says so and tells the owner to remove HUI under Apps in Shopify admin. Opening HUI from Shopify admin again offers to link again.

**Token refresh:** before a request, HUI refreshes when the access token has under 5 minutes left, under a row lock on the installation so two workers never refresh at once. A refresh Shopify rejects marks the installation and its connection broken ("Shopify stopped accepting HUI's access. Open HUI from Apps in your Shopify admin to reconnect.") with no retry loop. A daily job refreshes any installation whose refresh token is within 30 days of its 90-day expiry, so a quiet store is not dropped.

### 3. Billing

> **Superseded 2026-12-18 by plan 11b** (`docs/superpowers/specs/2026-12-16-shopify-plan-sync-design.md`): HUI creates each charge through Shopify's Billing API from its own plan list. Shopify App Pricing, the Shopify-hosted plan page, welcome links, plan handles and the Partner API are not used. A plan paid through a store is the whole account's plan (D1-D12).

A Shopify-connected store pays for HUI **through Shopify** (Shopify App Pricing), per store. HUI's Stripe plans keep covering WordPress and manual sites.

- **Plans** are set by Edmond in the Partner Dashboard listing form, not in code (Open decision 2). HUI's code knows only "this store has an active plan" and the plan's handle.
- **Choosing a plan:** HUI links to Shopify's hosted plan page for the store. After approval Shopify sends the merchant to the plan's welcome link, `https://huiformula.com/api/shopify/billing/return`, where HUI re-checks the store with the Partner API and forwards to the site.
- **Is the store paying?** HUI asks the Partner API (`activeSubscription`) and keeps the answer on the installation (plan handle, active or not, when checked). It re-checks at the welcome link, when the `app_subscriptions/update` webhook arrives, when Settings opens with an answer older than 6 hours, and daily. An API failure never downgrades a store: the last known answer stands.
- **What the plan unlocks:** the whole of HUI for the one site linked to that store (daily checks, review queue, one-click changes, articles at the Starter allowance). That site does not count against the account's Stripe site limit, and the account needs no Stripe plan for it.
- **Without a plan:** the store stays linked and HUI still reads it, but nothing is applied or published through the app; the queue and Settings say "Choose a plan in Shopify" with the link. Accounts on HUI's beta list can apply without a plan (for Edmond's own testing).
- **Changing or cancelling** happens on Shopify's plan page, linked from Settings and from HUI's billing page (1.2.3). Uninstalling ends the Shopify plan.
- **Listing honesty (4.2.1):** the pricing section states that AI work runs on the merchant's own AI provider key and that the provider bills that usage separately.

### 4. IP allowlist

Measured with a real probe on 2026-12-16:

| Where HUI calls Shopify from | Egress address | Network |
|---|---|---|
| Vercel functions (project `hui`, region `iad1`, Pro plan) | `143.13.16.104` | AS922 (Vercel), US |
| Trigger.dev workers (Free plan, `us-east-1`) | `44.221.103.117` | AS14618 (Amazon), US |

- **Allowlist:** networks **AS922, AS14618, AS16509**, limited to **United States**. AS16509 is Amazon's other network; AWS addresses in `us-east-1` appear under either, so both are listed. No fixed IP addresses: Trigger.dev's static IPs need a paid plan, which is not bought.
- An ASN allows every customer of that provider in that country, so the allowlist limits a stolen token to "something running on Vercel or AWS in the US". That is what Shopify offers for serverless hosts; encryption at rest and one-hour tokens remain the main protection.
- **When to enforce:** the list is entered now with enforcement **off**. After the first real install on the development store (plan Task 9) both hosts have made real calls; run "Test against recent traffic" and confirm neither would be blocked. Turn **Enforce IP allowlist** on at the end of the development-store test (plan Task 15), confirm a request from outside the list gets 403 and HUI's own calls still pass, and keep it on. It must be on before the app is submitted for review.
- **If a host moves** (another Vercel region, another Trigger.dev region or plan), probe again before the change ships and add the country or network first. The list can be edited at any time in the Dev Dashboard without releasing an app version.
- A 403 from Shopify fails the item with plain copy and does not mark the connection broken (§5); the runbook tells Edmond to check the allowlist first.

### 5. Changes through the review queue

Nothing about approval, auto switches, the stale check, read-back or undo changes: Shopify items are ordinary `change_items` with `mode: "shopify"`, applied by the existing `change-item` task through a `shopifyConnector` that implements the existing `Connector` interface. An item is applied only while the store's Shopify plan is active (§3).

| Change type | Products | Collections | Pages | Blog articles | How |
|---|---|---|---|---|---|
| `seo_title` | yes | yes | yes | yes | metafield `global.title_tag` (`metafieldsSet`; cleared with `metafieldsDelete`) |
| `meta_description` | yes | yes | yes | yes | metafield `global.description_tag` |
| `content_edit` (one section) | `descriptionHtml` | `descriptionHtml` | `body` | `body` | `productUpdate` / `collectionUpdate` / `pageUpdate` / `articleUpdate` |
| `broken_link_fix`, `internal_link` | yes | yes | yes | yes | same body field, existing `content.ts` transforms |
| `image_alt` | product media + images in the description | images in the description | images in the body | images in the body | `fileUpdate { id, alt }` for media; `setImageAlt` on body HTML |

- **Reads** come from the Admin API, never from the rendered page: "nothing set" (no metafield) is `null`, and a value HUI could not read is "Could not read".
- **Body writes** re-read the body in the same call and splice the change into that fresh copy with the existing transforms (no re-serialising), then read back. If Shopify stored something different from what HUI sent, the item fails and says what is live now (existing behaviour).
- **Image alt** on product media is matched from the crawled image URL to exactly one media image by file name (ignoring size and version parameters). No match, or more than one, means HUI can't apply it and the item is manual.
- Every other change type falls back to manual on Shopify, as unsupported types do on WordPress. WordPress-only ideas (`post_terms`, `site_tagline`, `seo_template`, `excerpt`) are not proposed for a Shopify site.
- `faq_section` and `summary_block` depend on Shopify keeping HUI's HTML comment markers in body HTML. That is not documented, so they stay manual until the development-store test confirms it (Open decision 10).
- **Rate limiting:** the client reads `throttleStatus` from every response and waits before a request the bucket can't afford; a `THROTTLED` answer is waited out and retried a bounded number of times, then handed to the task's own retry as a transient failure. HUI's queries stay small (one object, short lists), and the `change-item` task already runs one write per site at a time.
- **Errors:** HTTP 401 after a forced refresh means access is gone (connection marked broken, item failed with reconnect copy, no retry). 5xx, 429, timeouts and `THROTTLED` are transient. A 403 (missing scope, or the IP allowlist) and `userErrors` fail the item with plain copy and do **not** mark the connection broken.

### 6. URL → object mapping

`resolve(url)` accepts only the store's primary host or its myshopify host and maps by handle. A URL with a Markets locale prefix (`/fr/products/bear`, `/en-ca/pages/about`) is unmapped and therefore manual, not mapped with the prefix dropped: the SEO title and description metafields hold the primary-locale text, so writing them from a translated page's proposal would change the wrong language (Task 5 ruling).

| Path | Object | Lookup |
|---|---|---|
| `/products/<handle>`, `/collections/<c>/products/<handle>` | product | `productByIdentifier(identifier: { handle })` |
| `/collections/<handle>` | collection | `collectionByIdentifier(identifier: { handle })` |
| `/pages/<handle>` | page | `pages(query: "handle:<handle>")`, exact handle match |
| `/blogs/<blog>/<handle>` | article | `articles(query: "handle:<handle>")`, exact handle **and** blog handle match |

Exactly one match is required. Everything else is unmapped and therefore manual: locale-prefixed paths, the home page, `/collections/all`, vendor and type collections, tag-filtered collection URLs, blog index pages, `/search`, `/cart`, `/policies/*`. The numeric id is stored in the target, so a later handle change does not break an approved item.

### 7. Articles

An approved article on a Shopify site is created with `articleCreate` in the chosen blog: title, sanitised HTML body, handle from the slug, summary from the meta description, author name, and `isPublished` from the site's existing "When you approve" setting (draft = hidden). The meta description is then written to `global.description_tag` through the same path as any other item; if that write fails the article stays published with the existing partial note and "Retry".

- **Blog:** the article Edit form's existing picker lists the store's blogs. Nothing chosen means the store's oldest blog (Open decision 11).
- **No duplicates:** a retry first looks for an article with the same handle and title created since the publish began and adopts it, as WordPress publishing does.
- **Unpublish:** hides the article (`isPublished: false`) and frees its handle by renaming it (`<handle>-removed-<id>`), the way WordPress's trash does. The article goes back to "ready" in HUI; the hidden copy stays in Shopify admin for the owner to delete or restore (Open decision 9). An article already deleted in Shopify is reported as "already removed".
- The link HUI shows is the storefront URL (`https://<primary host>/blogs/<blog>/<handle>`); for a hidden article HUI says it is hidden and where to find it in Shopify admin.

### 8. Webhooks

One endpoint, `POST /api/shopify/webhooks`. It reads the raw body, verifies the HMAC (401 on failure, nothing else done), drops duplicates by `X-Shopify-Webhook-Id`, and then:

- **`app/uninstalled`** → the store's installation becomes uninstalled, both tokens are wiped, its plan is recorded as none, the linked site's connection becomes disconnected, auto switches are cut to nothing, and Settings says "HUI was removed from this Shopify store." A delivery older than the current installation (a late retry after a reinstall) is ignored. Later applies fail with "not connected" without calling Shopify.
- **`app_subscriptions/update`** → a hint only: HUI re-checks the store's plan with the Partner API (§3). The payload is not trusted for access.
- **`customers/data_request`, `customers/redact`** → acknowledged with 200. HUI holds no customer data from Shopify, so there is nothing to return or delete; the topic and shop are logged, never the body.
- **`shop/redact`** (sent 48 hours after uninstall) → HUI deletes what it got through the app for that store: the installation record, the connection row and that site's Shopify-applied queue items (Open decision 8). The site, its crawl data (public web pages) and its articles (HUI's own writing) stay. A store that was reinstalled in the meantime is left alone.

### 9. Data model

> **Superseded 2026-12-18 by plan 11b** (`docs/superpowers/specs/2026-12-16-shopify-plan-sync-design.md`): migration 0023 adds the billing columns and the tables `shopify_plan_remainders` and `shopify_created_charges` (D7 and section 3 there).

- New table `shopify_installations`, one row per store: store address (key), Shopify shop id, name, primary host, app client id, granted scopes, status (`active` / `error` / `uninstalled`), access token and refresh token (encrypted), both expiry times, installed and uninstalled times, last error, plan handle, plan active or not, when the plan was last checked.
- `connections`: `platform` gains `"shopify"`; new nullable columns `shop_domain` and `connected_at`. A Shopify row holds no secret; it points at the installation by `shop_domain`. One live connection per shop (partial unique index).
- `change_items.mode` gains `"shopify"`. Queue code that today says `mode === "wordpress"` asks "is this applied through a connector" instead, and an item is only ever applied by the platform it was proposed for.
- `ChangeTarget.objectType` gains `"product"`, `"collection"`, `"article"`.
- `articles.wp_post_id` and `articles.category_id` widen from 32-bit to 64-bit integers (Shopify ids don't fit in 32 bits). The column names stay; they now mean "the post or article on the connected platform".
- `site_settings` gains an encrypted storefront password (§11).
- New table `shopify_webhook_events` (delivery id, topic, shop, received at) for de-duplication, pruned after 30 days.
- Entitlement becomes per site: a site is paid for when its store's Shopify plan is active, or else by the account's Stripe plan or beta access as today. Sites paid for through Shopify are left out of the Stripe site count.
- Account deletion and site deletion cover the new columns and tables. Deleting an account cannot uninstall the app from the store; HUI wipes the store's tokens and tells the owner to remove the app in Shopify admin.

### 10. Settings UI

> **Superseded 2026-12-18 by plan 11b** (`docs/superpowers/specs/2026-12-16-shopify-plan-sync-design.md`): plan links open HUI's plan picker, not a Shopify page (D10).

The Connection card, for a site with no live connection, keeps the WordPress form and adds a Shopify block: one line of explanation and the button "Install HUI from the Shopify App Store" (a link to the listing; shown as "not available yet" until the listing exists). No store address field. For a connected store: store name and address, status, plan ("billed by Shopify", with "Change plan in Shopify"), what HUI can change in one click (the five types, grouped by Products / Collections / Pages / Blog posts), last check, Disconnect with the note that the app and its charge are removed in Shopify admin. Copy stays in the plain voice of the WordPress card. No token is ever sent to the client.

### 11. Password-protected storefronts

HUI's proposals come from crawling the public storefront. A development store, and a real store before launch, answers every page with a password page, so HUI would find nothing to fix, on Edmond's test store and on a Shopify reviewer's.

- When the crawl of a Shopify-connected site lands on the storefront password page, the site shows: "This store's storefront is behind a password. Enter the storefront password (Shopify admin → Online Store → Preferences) so HUI can read your pages."
- The owner saves the password in Settings; it is stored encrypted and never shown again. The crawler signs in to the storefront with it at the start of each crawl and sends the resulting cookie only to that store's own host.
- A wrong or changed password shows the same notice again; nothing else changes.
- The mechanics of the password page are not documented on shopify.dev; the builder confirms them on the development store before writing the code, and also records what that store's `robots.txt` says to HUI's crawler (Open decision 5).

### 12. App Store listing and review

Edmond owns the listing; the plan prepares the material.

- **Listing (Partner Dashboard):** app name (Open decision 6) matching the name in the configuration; icon; a feature image or short video (1600×900); 3 to 6 desktop screenshots (1600×900, at least one of the real UI, no browser chrome); a 100-character introduction; app details; feature list; accurate category tags; languages (English); privacy policy and terms URLs; support email; the pricing plans (§3). No statistics, guarantees, testimonials, links or prices in text or images outside the pricing section, and no Shopify logos. The Snack Plushies numbers stay on huiformula.com, not in the listing.
- **For the reviewer:** a screencast (install from Shopify → sign in → link → choose plan → crawl → approve a fix → see it in Shopify admin → undo → publish and unpublish an article → uninstall), step-by-step testing instructions, and a dedicated HUI test account with an email and password, already verified, with no 2FA, that keeps working after publication (Open decision 4). The instructions say to enter the reviewer's storefront password (§11).
- **Free to test:** each paid plan is marked "Free for partners and developers" so a reviewer's store can choose it without paying.
- **Before submitting:** Shopify's automated checks on the review page pass (immediate OAuth after install, redirect to UI, uninstall and reinstall, compliance webhooks); the IP allowlist is enforced; the emergency developer contact is set; the app is finished and stable on the development store.
- **After approval:** install on Snack Plushies from the listing, link it to its existing HUI site, and repeat the test protocol on four dedicated test objects there.

## Delivery

One plan (Plan 11), in this order: data model → platform-neutral queue and publish seams → OAuth and HMAC → API client and token refresh → connector (mapping and SEO fields, then body and alt) → installation and linking → install routes, link page and Settings → **first real install on the development store (first live API call, allowlist test)** → Shopify billing and per-site entitlement → webhooks → article publish → password-protected storefronts → release, development-store test, allowlist enforcement → listing, reviewer material, submission → Snack Plushies after approval. Connector tasks go to the most capable model.

## Success criteria

- Edmond installs HUI on a development store in the Hui Formula organisation from the Dev Dashboard, lands in HUI without typing a store address, signs in and links the store; the tokens are stored encrypted and never appear in logs, run rows or the page.
- One real Admin API call from a Vercel route and one from a Trigger.dev task succeed, and both pass "Test against recent traffic"; with enforcement on they still pass and a call from outside the list gets 403.
- The store chooses a plan on Shopify's plan page and HUI shows it as active within a minute; without a plan nothing is applied.
- On one dedicated test product, test collection, test page and test blog article: each supported type is proposed, approved, applied, verified in Shopify admin, and undone. One stale case per object type writes nothing.
- One article is drafted, approved, appears hidden in the store's blog, is published, then unpublished.
- Removing the app in Shopify admin disconnects the site in HUI within a minute; installing it again reconnects through OAuth; a forged install request, callback or webhook changes nothing (tested).
- Auto switches stay off throughout; no item is applied without approval (tested).
- Shopify's automated pre-submission checks pass and the app is submitted for review. After approval the same protocol passes on Snack Plushies.

## Open decisions (each with a recommended default)

> **Superseded 2026-12-18 by plan 11b** (`docs/superpowers/specs/2026-12-16-shopify-plan-sync-design.md`): decisions 2 and 3 are settled there: website prices, no trial, one plan per account.

1. **Standalone or embedded.** *Recommended:* standalone (not embedded), as the app is configured today. It meets the written App Store requirements with the least new code, and HUI's dashboard stays one product for every platform. *Cost of that choice:* no "Built for Shopify" badge, and a reviewer may still ask for an in-admin page; the fallback is the one-page embedded home described in Design §1, roughly one extra plan task. *Alternative:* build that page now.
2. **Shopify plans and prices.** Shopify must bill a store that uses the app. *Recommended:* Shopify App Pricing with one public plan, "HUI for one store", at the Starter price (USD 49 per month, USD 490 per year), marked free for partners and developers, plus a private USD 0 plan for Edmond's own stores. *Trial:* HUI has no trial elsewhere (the free audit is the trial, with a 14-day money-back promise); on Shopify a refund is a manual credit, so *recommended* is a 14-day free trial on the Shopify plan in place of the money-back promise. *Alternatives:* mirror Starter / Pro / Agency in Shopify (a store's plan would then set limits for a whole HUI account, which Shopify's per-store billing does not model well); or the legacy Billing API (more code, no benefit).
3. **Stores that belong to an account already paying HUI through Stripe (agencies).** Requirement 1.2 reads as "every charge for the app goes through Shopify". *Recommended:* every store connected through the app needs its own Shopify plan, and that site is left out of the Stripe site count so nobody pays twice; for Agency customers Edmond can offer a private Shopify plan at the extra-site price (USD 19 per month) to the stores they name. *Not recommended without Shopify's written agreement:* letting a Stripe plan cover a connected store with no Shopify charge. Ask Partner Support whether that is acceptable for agency-managed stores before building it.
4. **Reviewer test account and AI key.** HUI is bring-your-own-key, and a reviewer has no AI key. *Recommended:* a dedicated test account (email and password, verified, no 2FA) that carries an AI key paid by HUI with a low monthly cap, used only for review. *Alternative:* ask the reviewer to supply a key (likely to stall the review).
5. **Password-protected storefronts.** *Recommended:* build the storefront-password support in Design §11; it is needed to test on any development store. HUI's crawler keeps obeying `robots.txt`; if a protected store's `robots.txt` disallows everything, Edmond decides whether an owner who connected the store and gave its password counts as permission for HUI to read it (recommended: yes, for that store only, said plainly in Settings). *Alternative:* build findings for Shopify sites from the Admin API instead of the crawl (a larger change, not planned).
6. **Listing name.** "HUI" alone is short and may be judged too generic (4.1.2). *Recommended:* "HUI: SEO Fixes & Blog Posts" on the listing, with "HUI" kept as the configuration name (the two must share a word, 4.1.1). Edmond picks the wording.
7. **The unused custom-distribution app (`460675612673`, also named HUI).** *Recommended:* delete it once the public app has passed the development-store test, so nobody installs or configures the wrong "HUI". Leaving it is harmless; it has no installs and no secrets in use. Edmond's preference decides.
8. **What `shop/redact` deletes.** *Recommended:* the installation record, the connection row and that site's `mode = "shopify"` change items (their stored values were read through the app; undo is impossible after uninstall anyway). Keep the site, crawl data and HUI-written articles.
9. **What Unpublish does in Shopify.** *Recommended:* hide the article and rename its handle so a re-publish gets the clean URL; never delete. Alternatives: hide only (a re-publish then gets a `-1` URL), or delete (clean, but permanent and loses any edits made in Shopify).
10. **`faq_section` and `summary_block` on Shopify.** *Recommended:* manual in this round; turn them on (a one-line capability change) once the development-store test shows Shopify keeps HUI's comment markers in body HTML.
11. **Default blog and author for new articles.** *Recommended:* the store's oldest blog unless the owner picks one in the article's Edit form; author name = the store's name. A per-site default can come later if Edmond wants one.
12. **Which SEO write path for products and collections.** They also accept `seo { title description }` on `productUpdate` / `collectionUpdate`. *Recommended:* the `global.title_tag` / `global.description_tag` metafields for all four object types: one code path, a true "nothing set" state, and no dependence on `collectionUpdate`, whose input argument is being renamed in `2027-01`.
13. **Where the app's configuration lives.** *Recommended:* `shopify/shopify.app.toml` in the repo, released by Edmond with Shopify CLI (`shopify app deploy`), so scopes, URLs and webhooks are reviewed like code. The IP allowlist, listing and plans stay in Shopify's dashboards and are written down in the runbook.

Closed by Edmond on 2026-12-15 / 16 (no longer open): who owns the app (the Hui Formula Partner organisation, public distribution) and the IP allowlist (Design §4).

## Left to the builder

Exact GraphQL documents (confirm every field against the `2026-10` Admin schema and the Partner API schema by introspection before use); the exact pattern of Shopify's hosted plan page URL and the Partner API endpoint and id formats (from the Shopify App Pricing pages named under Sources); file-name matching rules for product media; error copy wording in the voice of the WordPress messages; how long the client waits on `THROTTLED` before giving the attempt back to the task; the storefront password form's field names.
