# HUI Plan 11b — Shopify plans are HUI account plans Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A plan chosen in a Shopify store (Starter, Pro or Agency, same prices as huiformula.com) becomes the HUI account's plan: its site limit and article allowance cover that store and the account's other sites, exactly as the same tier bought through Stripe. An account has one plan, billed by Shopify or by Stripe. Agency through Shopify stops at 10 sites with a clear message. The website's billing page shows "Billed by Shopify in <store>" instead of Stripe checkout, and upgrades, downgrades, cancellation and uninstall move the account's limits the way Stripe changes do.

**Architecture:** One small new table (plan remainders, for the paid time left after the billing store is uninstalled). `PLANS` in `src/lib/billing/plans.ts` stays the only definition of tier limits and gains the Shopify handle → tier map. The Partner API check (`refreshShopifyBilling`) additionally stores the billing interval and the scheduled-cancellation flag on the installation. A new module derives the **account's Shopify plan** from the account's live Shopify links and its unexpired plan remainders (highest tier wins) and `getAccountEntitlement` merges it with the Stripe mirror (higher tier wins; never a sum). `getSiteEntitlement*` keep their names and return the account's entitlement, so the per-site Shopify entitlement and every `shopifyLinkedSite` exclusion ("Option A") disappear. Writes through the Shopify app stay gated on a plan billed by Shopify (or beta). A small Stripe step schedules an overlapping Stripe subscription to end when the account's plan has moved to Shopify.

**Tech Stack:** Next.js 16.5 App Router (cacheComponents; read `node_modules/next/dist/docs/app/api-reference/file-conventions/route.md` and the server-actions guide before touching routes or actions), Drizzle + Postgres (PGlite in tests), Trigger.dev v4, Stripe SDK (already a dependency), vitest, pnpm. Shopify Partner API `2026-10`. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-16-shopify-plan-sync-design.md` (decisions D1–D11, **all confirmed by Edmond on 2026-12-16**: D2 strict; D4 honours the paid remainder after uninstall; D11 no trial). It amends `docs/superpowers/specs/2026-12-15-shopify-connector-design.md` and follows plan 11 (`docs/superpowers/plans/2026-12-15-hui-plan-11-shopify-connector.md`, ledger `.superpowers/sdd/2026-12-15-hui-plan-11-shopify-connector/progress.md`).

## Before executing

1. Edmond confirmed D1–D11 on 2026-12-16: D2 strict (Task 7 stays), D4 with the paid remainder (Task 10), D11 no trial (Partner Dashboard only; no code depends on it, and a trial, if ever added, already counts as active).
2. Re-read `src/lib/billing/{plans,entitlement,site-limit,shopify-billing,checkout,sync}.ts`, `src/lib/dashboard/add-site.ts`, `src/lib/daily/entitlement.ts`, `src/lib/ai/credentials.ts`, `src/components/billing/overview.tsx`, `src/components/site/settings-content.tsx`, `src/app/(app)/shopify/link/actions.ts`, `src/app/billing/actions.ts` and adapt names to their current shape.
3. Check `drizzle/meta/_journal.json`: the next free migration is expected to be `0023` (plan 9 now reserves `0024`). If another migration landed first, take the next free number and tell the controller.
4. Confirm by introspection (or `shopify.dev/docs/api/partner/2026-10/objects/ActiveSubscription`) before Task 2: the field `billingPeriod` and the exact values of its enum `AppPricingInterval`; the field `currentBillingCycle` and the name of the `BillingCycle` field that holds the cycle's end; and that `activeSubscription` still answers for a store that has uninstalled the app (it takes only the app id and shop id). Record the three findings in the ledger. A mismatch is a plan bug to report, not to guess around.
5. Ask the controller for the handles Shopify actually shows in the Partner Dashboard if Edmond has already created the plans; otherwise use the spec's (`starter`, `pro`, `agency`, `internal`).

## Global Constraints

- **One plan per account; plans never add up.** Two paying stores, or a store plus Stripe, give the higher tier, not more sites.
- **Tier limits come only from `PLANS`.** No site count, article count or price is written anywhere else (the one Shopify-only number is Agency's cap, which is `PLANS.agency.includedSites`).
- **"Paying" is what the Partner API last said.** URL parameters and webhook payloads grant nothing; a Partner API failure never changes a stored answer, so a tier neither rises nor falls on an outage.
- **Writes through the Shopify app** (`mode: "shopify"` apply, Shopify publish) run only while the account's plan is billed by Shopify, or the owner is on the beta list. A Stripe plan alone never unlocks them (App Store requirement 1.2).
- **No Stripe checkout, portal or price is offered to an account whose plan is billed by Shopify**, and no Stripe checkout to an account whose only route to a plan is a linked store.
- **Shopify route (spec D10):** an account billed by Shopify, or with a live Shopify-linked site and no Stripe access subscription, or whose browser holds an unexpired store pass, never gets a link to `/pricing` from the signed-in app. Every plan link for it is built by `planDestination` and points to Shopify's plan page (or `/dashboard/billing`).
- **Nothing is deleted when limits drop:** sites over the limit are paused (newest first, `enforceSiteLimit`), never removed. HUI never deletes store content.
- **Logs carry `err.name`, topic and shop domain only**: never a token, the Partner API token, a plan-page URL with parameters, a webhook body or an email address.
- **Secrets** stay where plan 11 put them; nothing new is stored encrypted, and no token reaches client props.
- **Migrations are generated with drizzle-kit** (`pnpm db:generate --name <name>`), never hand-written, so the journal `when` is later than `0022`'s. Read the generated SQL before committing.
- **Paid remainder (spec D4):** after the billing store is uninstalled the account keeps its tier until the stored end of the billed cycle, never longer; the end date comes only from a Partner API answer HUI stored, never from a webhook payload or a URL. Nothing is ever written to an uninstalled store.
- **Deploy order: migration → worker → web.**
- Tests never touch the network: every fetch is an injected `FetchLike`, Stripe is a fake object; the Partner API fake is `tests/helpers/fake-shopify.ts`. Test shop domains look real (`hui-dev-test.myshopify.com`).
- Route handlers export only HTTP method functions. Server actions re-check session and ownership.
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Do not create git branches; do not push.

## Review Focus

1. **Two paying stores on one account** (Starter in store A, Pro in store B) → the account is Pro with 5 sites, not 6; cancelling B drops it to Starter and pauses the 4 newest sites; nothing is deleted. Pinned in Task 3 (`the highest tier among paying stores wins`, `plans never add up`) and Task 5 (`a downgrade pauses the newest sites and an upgrade resumes them`).
2. **A forged or stale "you paid" signal:** the welcome link with someone else's `shop` or an invented `plan_handle=agency`; a store that pays but is linked to no account; a store linked to another account → the caller's account gains nothing. Pinned in Task 3 (`a paying store linked to another account gives this account nothing`, `a paying store with a disconnected link gives nothing`) and Task 2 (`the stored handle is the Partner API's, not the URL's`).
3. **A handle HUI does not know** (typo in the Partner Dashboard, a future private plan) → Starter limits, never Agency and never "no plan". Pinned in Task 1 (`an unknown handle is Starter`) and Task 3.
4. **A Stripe-only account with a linked store** → reads and proposals run, the site counts toward the Stripe limit, and an approved Shopify item is not written and Shopify is never called. Pinned in Task 4 (`shopifyWriteAllowed is false for a Stripe-only account`) and Task 5 (`a Shopify-linked site counts toward the Stripe plan's site limit`).
5. **Agency through Shopify at 10 sites** → the eleventh "Add a site" is refused with the Shopify copy and no Stripe quantity call is made; an eleventh store linked from Shopify is added paused. Pinned in Task 5 (`Agency billed by Shopify refuses an eleventh site and never asks to confirm an extra site`, `an eleventh linked store is added paused`).
6. **An account on a Shopify plan posts the pricing form by hand** → no Stripe customer, no Checkout session. Pinned in Task 6 (`startCheckout makes no Stripe call for an account billed by Shopify`).
7. **A tier change with no status change** (Starter → Pro, both active; or Pro → Starter at cycle end) re-applies the site limit. Pinned in Task 2 (`a handle change with the same status re-applies the site limit`).
8. **The overlap step never ends a Stripe plan it should keep:** Shopify tier lower than Stripe's, Shopify plan gone again, subscription already ending, Stripe error → no update or a logged failure, never a cancelled higher plan. Pinned in Task 7.
9. **A merchant who came from Shopify looks for a way to pay** from the billing page, the add-site form, an unpaid report, a skipped audit, a locked tab or unpaid Settings → every link leads to Shopify's plan page or `/dashboard/billing`; none leads to `/pricing`, and a hand-posted pricing form opens no Checkout. Pinned in Task 11 (`no signed-in component links to /pricing directly`, one test per surface) and Task 6.
10. **The billing store is uninstalled mid-cycle** → the account keeps its tier until the stored cycle end and not a second longer; nothing is written to that store; one store never carries two accounts (relinking it elsewhere deletes the first account's remainder); a remainder cannot be minted from a forged webhook, an unknown end date or a store that was not paying; when it ends, sites over the next plan's limit pause and nothing is deleted. Pinned in Task 10.

---

### Task 1: Tier catalog for Shopify handles

**Files:**
- Modify: `src/lib/billing/plans.ts`
- Test: `tests/lib/billing/plans.test.ts` (extend)

**Interfaces:**
- Produces (`plans.ts`):
  - `export const SHOPIFY_PLAN_HANDLES: Record<string, PlanId> = { starter: "starter", pro: "pro", agency: "agency", internal: "agency" };`
  - `export function planFromShopifyHandle(handle: string | null | undefined): PlanId` — lowercases and trims; strips one trailing `-monthly`, `-annual` or `-yearly`; looks it up; **anything else, including empty or null, is `"starter"`** (a paying store is never locked out).
  - `export function isKnownShopifyHandle(handle: string | null | undefined): boolean` (same normalisation; for the one log line in Task 2).
  - `export const PLAN_RANK: Record<PlanId, number> = { starter: 1, pro: 2, agency: 3 };`
  - `export function shopifySiteLimit(plan: PlanId): number` — `PLANS[plan].includedSites` (Agency is 10: no extra sites through Shopify).
  - `export function shopifyListingPlans(): { name: string; handle: string; monthlyUsd: number; yearlyUsd: number; sites: number; articlesPerSite: number }[]` — the three public plans in order, every number read from `PLANS`.

- [ ] **Step 1: Write failing tests** in `plans.test.ts`:
  - `maps the three public handles and the internal plan` (`starter`→starter, `pro`→pro, `agency`→agency, `internal`→agency).
  - `accepts an interval suffix and any case` (`Pro-Annual`, ` pro-monthly `, `agency-yearly`).
  - `an unknown handle is Starter` (`"enterprise"`, `""`, `null`, `undefined`, `"pro-max"`), and `isKnownShopifyHandle` is false for each.
  - `Agency through Shopify is limited to the included sites` (`shopifySiteLimit("agency") === 10`, `siteLimit("agency") === null` still).
  - `the listing rows match PLANS` (for each row: `monthlyUsd * 100 === PLANS[id].monthlyCents`, `yearlyUsd * 100 === PLANS[id].annualCents`, `yearlyUsd === monthlyUsd * 10`, `sites === PLANS[id].includedSites`, handle maps back to the same id; exact expected array `[{Starter, starter, 49, 490, 1, 8}, {Pro, pro, 129, 1290, 5, 20}, {Agency, agency, 279, 2790, 10, 30}]`).
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/billing/plans.test.ts` — Expected: new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same test and `pnpm typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(billing): Shopify plan handles map to HUI tiers`

### Task 2: Schema; store the interval, scheduled cancellation and cycle end; react to tier changes

**Files:**
- Modify: `src/lib/db/schema.ts`, `src/lib/billing/shopify-billing.ts`, `src/lib/account/delete.ts`, `tests/helpers/fake-shopify.ts` (Partner API reply gains `billingPeriod` and `currentBillingCycle`)
- Create: `drizzle/0023_shopify_plan_sync.sql` via `pnpm db:generate --name shopify_plan_sync`
- Test: `tests/lib/billing/shopify-billing.test.ts` (extend)

**Interfaces:**
- Produces (schema, `shopifyInstallations`): `billingInterval: text("billing_interval").$type<Interval>()` (nullable); `billingCancelAtPeriodEnd: boolean("billing_cancel_at_period_end").notNull().default(false)`; `billingPeriodEnd: timestamp("billing_period_end", { withTimezone: true })` (nullable).
- Produces (schema, new table `shopifyPlanRemainders` / `shopify_plan_remainders`, used from Task 10): `id` uuid primary key default random; `accountId` text not null; `shopDomain` text; `shopName` text; `plan` text not null `$type<PlanId>()`; `interval` text `$type<Interval>()`; `endsAt` timestamptz not null; `createdAt` timestamptz not null default now; `index("shopify_plan_remainders_account_idx").on(accountId)`; `uniqueIndex("shopify_plan_remainders_account_shop_uq").on(accountId, shopDomain)`.
- Produces (`delete.ts`): `deleteAccount` deletes the account's `shopifyPlanRemainders` rows.
- Produces (`shopify-billing.ts`):
  - The `ACTIVE_SUBSCRIPTION` query also selects `billingPeriod` and `currentBillingCycle { <end field confirmed in Before executing 4> }`.
  - `ShopifyPlan` gains `interval: Interval | null` (mapped from the confirmed `AppPricingInterval` values: the yearly value → `"year"`, the 30-day value → `"month"`, anything else → `null`) and `periodEnd: Date | null` (the cycle's end; null when absent or unparseable).
  - `refreshShopifyBilling` writes `billingInterval`, `billingCancelAtPeriodEnd` and `billingPeriodEnd` with the answer (cleared to `null` / `false` / `null` when the answer is none). `markUninstalled` is not changed here: Task 10 owns what uninstall does with them.
  - "Changed" now means status **or** `planFromShopifyHandle(handle)` differs from the stored row's; either runs `afterBillingChange`. An interval-only or flag-only change writes the row and runs nothing.
  - An active answer whose handle is not `isKnownShopifyHandle` logs once per write: `shopify plan handle not recognised <shop>` (no handle text in the log).
- Unchanged: the attempt claim, the gaps, "a failure keeps the stored answer", return type.

- [ ] **Step 1: Write failing tests** in `shopify-billing.test.ts`:
  - `stores the interval, the scheduled cancellation and the cycle end` (reply: handle `pro`, yearly, `cancelAtEndOfCycle: true`, cycle end `2027-12-01T00:00:00Z` → row `billingPlan "pro"`, `billingInterval "year"`, `billingCancelAtPeriodEnd true`, `billingPeriodEnd` that instant).
  - `a reply without a billing cycle stores a null cycle end and the plan still counts as active`.
  - `one remainder per account and store` (second insert with the same pair throws); `deleting the account deletes its remainders` (in `tests/lib/account/delete.test.ts`).
  - `an unknown billing period is stored as null and the plan still counts as active`.
  - `a handle change with the same status re-applies the site limit` (account with 3 sites linked through an active `pro` store; reply now `starter` → `billingPlan "starter"` and the 2 newest sites have `pausedAt` set).
  - `an interval change alone does not touch sites` (no `pausedAt` change; row updated).
  - `the stored handle is the Partner API's, not the URL's` (call the welcome route handler with `?shop=<shop>&plan_handle=agency` while the fake answers `starter` → stored `starter`).
  - `none clears the interval, the cancellation flag and the cycle end`.
  - `an unrecognised handle is logged with the shop only` (spy on `console.error`/`console.warn`: the message contains the shop and not the handle).
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/billing/shopify-billing.test.ts tests/lib/account/delete.test.ts` — Expected: new tests FAIL.
- [ ] **Step 3: Add the columns and the table and generate the migration.** Read the SQL: exactly three `ADD COLUMN` statements on `shopify_installations`, one `CREATE TABLE "shopify_plan_remainders"` and its two indexes; the journal entry's `when` is later than `0022`'s.
- [ ] **Step 4: Implement** the query, mapping and change rule. (Site pausing in the third test depends on Task 5's count change only for Shopify-linked sites; if it fails for that reason alone, mark it `it.todo` here with a note and enable it in Task 5.)
- [ ] **Step 5: Run** the same test, `pnpm typecheck` — Expected: PASS.
- [ ] **Step 6: Commit** `feat(shopify): keep the plan's interval, scheduled cancellation and cycle end; tier changes re-apply limits`

### Task 3: The account's Shopify plan (model: most capable)

**Files:**
- Create: `src/lib/billing/shopify-account-plan.ts`
- Test: `tests/lib/billing/shopify-account-plan.test.ts`

**Interfaces:**
- Consumes: `planFromShopifyHandle`, `PLAN_RANK`, `liveShopifyLink` (`src/lib/connectors/shopify-links.ts`).
- Produces:
  - `export interface ShopifyPayingStore { shopDomain: string; shopName: string | null; siteId: string; siteDomain: string; plan: PlanId; interval: Interval | null; cancelAtPeriodEnd: boolean; installedAt: Date }` (Task 10 widens this list with remainders; keep the ordering in one exported comparator `byBestPlan`).
  - `export async function shopifyPayingStores(db: Db, accountId: string): Promise<ShopifyPayingStore[]>` — the account's sites joined to `connections` (live Shopify link) and `shopify_installations` with `status in ('active','error')` and `billingStatus = 'active'`; ordered best first: `PLAN_RANK` descending, then `installedAt` ascending, then `shopDomain`.
  - `export async function getShopifyAccountPlan(db: Db, accountId: string): Promise<{ billing: ShopifyPayingStore; others: ShopifyPayingStore[] } | null>` — first of the list and the rest (the rest are duplicate subscriptions); null when none.
  - `export function accountShopifyPaidSql(): SQL` — true (as SQL) when the account owning the row's site (`"sites"."account_id"`, so the query must select from `sites`) has any site with a live Shopify link to an installation whose `billing_status = 'active'`. Written out qualified, like `shopifyPlanActiveSql` today.

- [ ] **Step 1: Write failing tests** (PGlite; seed accounts, sites, connections, installations):
  - `no linked store gives null`; `a linked store without a plan gives null`.
  - `one paying store is the billing store` (plan from its handle, interval, shop name, site id).
  - `the highest tier among paying stores wins` (A `starter` installed first, B `pro` → billing B, others `[A]`).
  - `equal tiers: the store installed first is the billing store`.
  - `plans never add up` (two `starter` stores → plan `starter`).
  - `an unknown handle counts as Starter`; `the internal plan counts as Agency`.
  - `a paying store with a disconnected link gives nothing`.
  - `a paying store linked to another account gives this account nothing`.
  - `an uninstalled store gives nothing` (status `uninstalled`, even if `billingStatus` were left `active`).
  - `accountShopifyPaidSql is true for every site of the account and false for another account's site` (select it over `sites`).
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/billing/shopify-account-plan.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same test and `pnpm typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(billing): derive the account's plan from its paying Shopify stores`

### Task 4: Account entitlement from Shopify or Stripe (model: most capable)

**Files:**
- Modify: `src/lib/billing/entitlement.ts`, `src/lib/daily/entitlement.ts`, `src/lib/ai/credentials.ts`, `src/lib/billing/shopify-billing.ts` (`afterShopifyLinkChange`, `afterBillingChange` use the account rule)
- Test: `tests/lib/billing/entitlement.test.ts` (rewrite the Shopify cases), `tests/lib/daily/entitlement.test.ts` (extend; create beside the existing daily tests if absent), `tests/lib/ai/credentials.test.ts` (extend), `tests/lib/queue/apply.test.ts`, `tests/lib/articles/publish.test.ts` (adjust)

**Interfaces:**
- Produces (`entitlement.ts`):
  - `Entitlement` gains `billedBy: { shopDomain: string; shopName: string | null } | null` (set only when `source === "shopify"`). `source: "shopify"` now means the account's plan is billed by Shopify.
  - `getAccountEntitlement(db, u)`: reads the Stripe access subscription and `getShopifyAccountPlan`. Both → the higher `PLAN_RANK`; equal → Shopify. Shopify result: `{ source: "shopify", plan, status: "active", siteLimit: shopifySiteLimit(plan), articlesPerSite: PLANS[plan].articlesPerSite, canManageBilling: false, billedBy }`. Stripe result unchanged (`billedBy: null`). Neither → beta, else none, as today.
  - `getSiteEntitlement(db, u, siteId)` and `getSiteEntitlementById(db, accountId, siteId)`: keep their signatures; return the account's entitlement (the per-site Shopify branch is deleted). Update their doc comments.
  - `shopifyWriteAllowed(db, siteId)`: the site's owner has a paying Shopify store (`getShopifyAccountPlan` non-null), or is a verified beta user. A Stripe subscription alone is not enough.
  - `aiKeyAllowed(db, u)`: `hasPaidAccess(await getAccountEntitlement(db, u))`.
  - Delete `hasAnyShopifyPaidSite`, `shopifyPlanActiveSql`; keep `shopifyPlanActive(db, siteId)` only if still used (it should not be).
  - `getPaidState`: unchanged shape; with or without `siteId` it is the account's state.
- Produces (changed behaviour):
  - `daily/entitlement.ts` `isSiteEntitled`: `shopifyPaid` uses `accountShopifyPaidSql()`.
  - `credentials.ts` `usesHouseKey`: `hasPaidAccess(await getAccountEntitlementById(db, accountId))` only.
  - `shopify-billing.ts`: `afterBillingChange` and `afterShopifyLinkChange` call `startFirstAuditOnce` for **every** unpaused site of the account that never had a page-reading run, when the account now has paid access from any source (a store linked before the plan, or a second store linked to an already-paying account).

- [ ] **Step 1: Write failing tests**
  - `entitlement.test.ts`: `a Pro plan bought in a store makes the account Pro` (siteLimit 5, articlesPerSite 20, source shopify, `billedBy.shopDomain`, `canManageBilling` false); `every site of the account has that entitlement` (`getSiteEntitlement` for a WordPress site and a plain site of the same account → the same object); `Agency billed by Shopify has a site limit of 10`; `Stripe Agency has no site limit` (unchanged); `Stripe and Shopify together give the higher tier` (Stripe pro + Shopify starter → pro, source subscription; Stripe starter + Shopify pro → pro, source shopify); `equal tiers are billed by Shopify`; `shopifyWriteAllowed is false for a Stripe-only account, true once a linked store pays, true for a beta account`; `shopifyWriteAllowed is true for a second store covered by the first store's plan`; `losing the store's plan leaves the account with none` (and `getPaidState(...).inactive` stays false when there never was a Stripe plan).
  - `daily/entitlement.test.ts`: `a WordPress site runs daily on a plan billed by Shopify`; `no site runs when the store's plan is none`.
  - `credentials.test.ts`: `an account billed by Shopify with no key of its own gets the house key`; `an account with a linked store and no plan gets no key`.
  - `shopify-billing.test.ts`: `when the plan becomes active every never-audited site of the account gets its first audit once`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/billing tests/lib/daily tests/lib/ai/credentials.test.ts` — Expected: new tests FAIL; delete or rewrite the old `a store's plan covers only its own site` and Starter-limits cases (they assert the withdrawn behaviour).
- [ ] **Step 3: Implement.** Then `grep -rn "hasAnyShopifyPaidSite\|shopifyPlanActiveSql" src tests` → no hits.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm vitest run tests/lib` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(billing): one plan per account, from Shopify or Stripe`

### Task 5: Every site counts; Agency through Shopify stops at 10 (model: most capable)

**Files:**
- Modify: `src/lib/billing/site-limit.ts`, `src/lib/billing/checkout.ts` (`activeSiteCount`), `src/lib/dashboard/add-site.ts`, `src/app/(app)/dashboard/actions.ts`, `src/components/dashboard/add-site-form.tsx`, `src/app/(app)/shopify/link/actions.ts`
- Test: `tests/lib/billing/site-limit.test.ts`, `tests/lib/billing/checkout.test.ts`, `tests/lib/dashboard/add-site.test.ts`, `tests/components/add-site-form.test.tsx` (all extend)

**Interfaces:**
- Produces (`site-limit.ts`):
  - Delete `shopifyLinkedSite` and every use of it (`enforceSiteLimit`, `syncAgencyExtraSites`, `sweepAgencyExtraSites`, `activeSiteCount`, `addSite`). All of the account's sites are counted, oldest first; none is exempt or force-resumed.
  - `enforceSiteLimit` otherwise unchanged (source none → left alone; `siteLimit === null` → resume all).
  - `syncAgencyExtraSites` stays a no-op without a Stripe access subscription, so an Agency plan billed by Shopify never creates a Stripe item.
- Produces (`add-site.ts`):
  - `AddSiteDecision` denied `site_limit` gains `billedBy: "shopify" | "stripe"` (from the entitlement's source; beta counts as `"stripe"` for copy).
  - `billedExtra` is true only for `source === "subscription"` with `siteLimit === null` (unchanged rule; a Shopify Agency entitlement has `siteLimit: 10`, so it is refused at 10 and never asked to confirm an extra site).
  - `viaShopify`: no longer skips the count for billing, but a store's site is **always added** (an install must not dead-end): it skips only the `site_limit` refusal. The caller then runs `enforceSiteLimit`, which pauses it when the account is over its limit. `runId` stays null (first audit comes from Task 4's rule).
- Produces (`add-site-form.tsx`): `site_limit` copy. Stripe (existing): unchanged. Shopify, Agency: `"Your Agency plan is billed by Shopify and covers 10 sites. Pause or remove a site to add another. Need more than 10? Email hello@huiformula.com."` Shopify, other tiers: `"Your plan includes N site(s). Upgrade in Shopify to add more."` with a link to the billing store's plan page (`shopifyPlanPageUrl`), passed down from the action as `planUrl`.
- Produces (`shopify/link/actions.ts`): after linking, call `enforceSiteLimit`; the result of the action is one of: redirect to Settings (`?shopify=connected`) when `shopifyWriteAllowed`; `{ choosePlan: { siteId, planUrl, reason } }` with `reason: "no_plan" | "move_from_stripe"` otherwise (`move_from_stripe` when the account has a Stripe access subscription). A site that ended up paused redirects to Settings, which already shows the paused notice.

- [ ] **Step 1: Write failing tests**
  - `site-limit.test.ts`: `a Shopify-linked site counts toward the Stripe plan's site limit` (Stripe starter, 1 plain site + 1 linked store site added later → the store's site is paused); `a downgrade pauses the newest sites and an upgrade resumes them` (Shopify pro with 4 sites → handle starter → 3 paused, oldest active → handle agency → all resumed); `losing the Shopify plan pauses nothing` (source none: `pausedAt` untouched); `an account billed by Shopify Agency makes no Stripe call` (`syncAgencyExtraSites` with a throwing Stripe fake resolves).
  - `checkout.test.ts`: `activeSiteCount counts Shopify-linked sites`.
  - `add-site.test.ts`: `Agency billed by Shopify refuses an eleventh site and never asks to confirm an extra site` (10 sites → `{ kind: "denied", reason: "site_limit", limit: 10, billedBy: "shopify" }`, `syncExtraSites` not called); `Pro billed by Shopify adds a WordPress site as its second site and queues its audit`; `Stripe Agency still asks to confirm the eleventh site` (unchanged); `a store's site is added even at the limit` (viaShopify at the limit → `added`); `an eleventh linked store is added paused` (through the link action's `enforceSiteLimit` call).
  - `add-site-form.test.tsx`: `shows the Shopify Agency limit message with the support address`; `shows the upgrade-in-Shopify link for Starter and Pro`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/billing tests/lib/dashboard/add-site.test.ts tests/components/add-site-form.test.tsx` — Expected: new tests FAIL; rewrite the old `a Shopify-billed site is not counted and not paused` cases (withdrawn behaviour). Enable any `it.todo` left by Task 2.
- [ ] **Step 3: Implement.** Then `grep -rn "shopifyLinkedSite\b" src` → no hits (the unrelated `shopifyLinkedSites` / `shopifyLinkedSiteIds` helpers stay).
- [ ] **Step 4: Run** `pnpm typecheck && pnpm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(billing): Shopify-linked sites count toward the plan; Agency through Shopify stops at 10 sites`

### Task 6: The website never sells Stripe to a Shopify-billed account

**Files:**
- Modify: `src/app/billing/actions.ts` (`startCheckout`, `changePlan`, `openBillingPortal`), `src/components/billing/overview.tsx`, `src/components/site/shopify-plan.tsx` (copy constants)
- Test: `tests/app/billing-actions.test.ts` (extend or create beside the existing billing action tests), `tests/components/billing-overview.test.tsx` (create; render the server component with seeded PGlite, as the other async component tests do)

**Interfaces:**
- Produces (`actions.ts`):
  - `startCheckout`: after the session and verified-email checks and **before any Stripe call**: if `getShopifyAccountPlan(db, user.id)` is non-null → `redirect("/dashboard/billing")`. Else, if the account has no Stripe access subscription and has a live Shopify-linked site → `redirect(shopifyPlanPageUrl(shop) ?? "/dashboard/billing")` (oldest linked store).
  - `changePlan`, `openBillingPortal`: unchanged for Stripe subscribers (an overlapping Stripe plan must stay manageable); for an account with no Stripe customer and a Shopify plan → `redirect("/dashboard/billing")` instead of `/pricing`.
- Produces (`overview.tsx`): replaces the "Shopify stores" card (per-store billing) with:
  - **Billed by Shopify** (entitlement source `shopify`): rows Plan (`PLANS[plan].name`), Billed (`Monthly` / `Annual`, omitted when the interval is unknown), `Billed by Shopify in <shop name or domain>`, Sites (`N of L sites`), `Ends at the end of the billing cycle` when `cancelAtPeriodEnd`; one button `Manage plan in Shopify` → that store's plan page; the line `Change or cancel your plan in Shopify. HUI has no separate charge.` No `ChangePlanForm`, no `Manage billing` form, no `/pricing` link.
  - **More than one paying store** (`others.length > 0`): a notice `You are paying for HUI in more than one store. One plan covers your whole account.` and, per other store, its name and `Cancel this plan in Shopify` → its plan page.
  - **Stripe subscription and a Shopify plan both live:** the Stripe card as today plus the notice `Your plan is also billed by Shopify in <store>. Your card plan ends on <date>.` (when `cancelAtPeriodEnd`) or `You have two plans. Keep one: cancel the Shopify plan in Shopify, or the card plan under Manage billing.`
  - **No plan, but a linked store:** `Choose a plan in Shopify` → the store's plan page, instead of the `/pricing` button.
- All plan-page links come from `shopifyPlanPageUrl` (null → the button is not rendered and the line says to open HUI from the Shopify admin's Apps list).

- [ ] **Step 1: Write failing tests**
  - `billing-actions.test.ts`: `startCheckout makes no Stripe call for an account billed by Shopify` (Stripe fake throws on any call; expects a redirect to `/dashboard/billing`); `an account with only a linked store is sent to the store's plan page`; `a Stripe subscriber with a linked store still reaches the portal`.
  - `billing-overview.test.tsx`: `shows Billed by Shopify in the store with the manage link and no Stripe controls` (text `Pro`, `Annual`, `Billed by Shopify in Hui Dev Test`, link href = plan page; no `Manage billing`, no `Change plan`); `shows the scheduled end`; `lists a second paying store with a cancel link`; `shows both plans when Stripe and Shopify are live`; `a linked store without a plan links to Shopify, not to /pricing`; `no token or shop gid in the rendered output`.
- [ ] **Step 2: Run** `pnpm vitest run tests/app tests/components/billing-overview.test.tsx` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm typecheck && pnpm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(billing): billing page for plans billed by Shopify; no Stripe checkout for those accounts`

### Task 7: End an overlapping Stripe plan when the plan moved to Shopify

Skip this task if Edmond chose the lenient D2.

**Files:**
- Create: `src/lib/billing/overlap.ts`
- Modify: `src/trigger/daily-loop-dispatch.ts` (run the sweep next to `sweepExtraSites`), `src/app/api/shopify/billing/return/route.ts` (best-effort call after the plan check, only when `isBillingConfigured()`)
- Test: `tests/lib/billing/overlap.test.ts`

**Interfaces:**
- Consumes: `currentAccessSubscription`, `getShopifyAccountPlan`, `PLAN_RANK`, `IN_LOCK_STRIPE_OPTIONS`, the operator-alert marker pattern in `src/lib/billing/sync.ts` / `notify.ts` (`hui_alert:` rows in `stripe_events`).
- Produces:
  - `export async function settleBillingOverlap(db: Db, accountId: string, deps: { stripe: Stripe; alert: (text: string) => Promise<void> }): Promise<"none" | "scheduled" | "kept">` — no Stripe access subscription or no Shopify plan → `"none"`. Shopify tier ≥ Stripe tier and the subscription is not already ending → `stripe.subscriptions.update(sub.id, { cancel_at_period_end: true }, IN_LOCK_STRIPE_OPTIONS)` under the per-account advisory lock `billing-overlap:<accountId>`, then one operator alert (marker `hui_alert:shopify_overlap:<subscription id>`, claimed first so it is sent once; text: account id, both tiers, Stripe period end; no email address) → `"scheduled"`. Shopify tier lower → `"kept"` and the same once-only alert. Never cancels immediately, never refunds, never touches the Shopify subscription.
  - `export async function sweepBillingOverlaps(db: Db, deps): Promise<{ scheduled: number; kept: number; failed: number }>` — every account with a Stripe access subscription and at least one paying store; one account's failure is logged by name and never stops the rest.
- The Stripe webhook mirror then records `cancelAtPeriodEnd` as for any scheduled cancellation; when the subscription ends, the existing `enforceSiteLimit` call settles the sites on the Shopify tier.

- [ ] **Step 1: Write failing tests** (Stripe fake recording calls):
  - `schedules the Stripe plan to end when the Shopify tier is the same or higher` (one `subscriptions.update` with `cancel_at_period_end: true`; returns `scheduled`; one alert).
  - `keeps a higher Stripe plan and alerts once` (Stripe agency, Shopify starter → no update, `kept`; a second call sends no second alert).
  - `does nothing without a Shopify plan` and `does nothing without a Stripe subscription`.
  - `does not update a subscription that is already ending`.
  - `a Stripe error is not swallowed by the single call and is counted by the sweep` (update throws → `settleBillingOverlap` rejects; `sweepBillingOverlaps` returns `failed: 1` and continues to the next account).
  - `the alert text has no email address and no token`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/billing/overlap.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement**; wire the sweep into the dispatch task and the best-effort call into the welcome route (wrapped in try/catch, logging `err.name` and the shop only; the redirect never depends on it).
- [ ] **Step 4: Run** `pnpm typecheck && pnpm test` — Expected: PASS (including `tests/trigger-config.test.ts`).
- [ ] **Step 5: Commit** `feat(billing): an overlapping Stripe plan ends at period end once the plan is billed by Shopify`

### Task 8: Settings, link page and queue copy for the four plan states

**Files:**
- Modify: `src/components/site/settings-content.tsx`, `src/components/site/shopify-plan.tsx`, the connection card that renders the Shopify plan line (`src/components/site/connection-card.tsx` or its current name), `src/components/site/shopify-link-content.tsx`, `src/lib/connectors/platform-copy.ts`, `src/lib/connectors/connections.ts` (`ConnectionSummary` plan fields)
- Test: `tests/components/connection-card.test.tsx`, `tests/components/settings-flash.test.ts` (extend), `tests/lib/connectors/` test for the summary (extend), a link-page test beside the existing one

**Interfaces:**
- Produces (`connections.ts`): the Shopify part of `ConnectionSummary` gains `plan: { state: "billing" | "covered" | "move_from_stripe" | "none"; tier: PlanId | null; interval: Interval | null; billingShopName: string | null; planUrl: string | null }` computed from `getShopifyAccountPlan`, `currentAccessSubscription` and the site's own shop:
  - `billing`: this store is the billing store → `"<Tier> plan, billed by Shopify"` + `Change plan in Shopify`.
  - `covered`: another store pays → `"Covered by your <Tier> plan, billed in <store>"`; no plan button for this store.
  - `move_from_stripe`: no paying store, the account has a Stripe access subscription → `"Your <Tier> plan is billed by card. To apply fixes to this store, move your plan to Shopify: choose <Tier> there. Your card plan then ends at the end of its period."` + `Move your plan to Shopify` (this store's plan page). When the Stripe plan is Agency with more than 10 sites, add `"Agency through Shopify covers 10 sites; your newest sites over 10 will pause."` When the subscription has the founding discount, add `"Your founding discount does not carry over."`
  - `none`: `"Choose a plan in Shopify"` (existing).
- Produces (`platform-copy.ts`): `SHOPIFY_PLAN_NEEDED_MESSAGE` stays for `none`; new `SHOPIFY_MOVE_PLAN_MESSAGE = "Your plan is billed by card. Move it to Shopify in Settings to apply this, then Refresh this item."`; `apply.ts` / `publish.ts` pick the message by whether the owner has a Stripe access subscription (one helper `shopifyWriteBlockedMessage(db, siteId)` in `entitlement.ts`).
- Produces (Settings): a Shopify site of a paying account shows the full paid Settings (it already does through `getPaidState`); the Disconnect note gains, for the billing store only, `"This store carries your HUI plan. Disconnecting it ends the plan for your other sites until you connect it again; cancel the store's plan in Shopify if you no longer want it. If you remove HUI from the store in Shopify, your plan stays until the end of the cycle Shopify already billed."`
- Produces (link page): the choose-plan step uses the action's `reason` (Task 5): `no_plan` → existing copy; `move_from_stripe` → the move copy above. A store linked to an account that already has a Shopify plan skips the step (redirect to Settings).

- [ ] **Step 1: Write failing tests**
  - connection summary: one test per state (`billing`, `covered`, `move_from_stripe`, `none`) asserting `state`, `tier`, `billingShopName`, and that `planUrl` is this store's page for `billing` / `move_from_stripe` / `none` and null for `covered`.
  - `connection-card.test.tsx`: `a covered store shows which store bills the plan and no plan button`; `the billing store's disconnect note says what disconnecting and removing the app each do to the plan`; `a card-billed account sees Move your plan to Shopify`; `the over-10-sites warning shows only for Agency with more than 10 sites`.
  - `apply.test.ts`: `a card-billed account's Shopify item fails with the move-plan copy and Shopify is never called`.
  - link page: `a second store on a paying account goes straight to Settings`.
- [ ] **Step 2: Run** `pnpm vitest run tests/components tests/lib/connectors tests/lib/queue/apply.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Copy in the plain voice of the WordPress card; no em dashes; no token or gid in props (assert in the card test that the serialized props contain neither `shpat_` nor `gid://`).
- [ ] **Step 4: Run** `pnpm typecheck && pnpm lint && pnpm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(shopify): plan line and choose-plan step for account-level plans`

### Task 9: Uninstall, cancellation and reinstall at the account level

**Files:**
- Modify: `src/lib/connectors/shopify-installation.ts` (`markUninstalled` follow-up), `src/lib/connectors/shopify-webhooks.ts` only if a follow-up is missing
- Test: `tests/lib/connectors/shopify-webhooks.test.ts`, `tests/lib/connectors/shopify-installation.test.ts` (extend)

**Interfaces:**
- No new export. Behaviour to pin (most of it should already hold after Tasks 2–5; fix what does not):
  - `app/uninstalled` for a store that is **not** paying (or whose cycle end is unknown) → installation `billingStatus none`, connection disconnected, no remainder; `enforceSiteLimit` runs once for the owner **after** the disconnect is committed. What uninstall does for a paying store is Task 10's.
  - Disconnect in HUI Settings of the billing store (app still installed) → the account's plan is the next-best paying store's, else its Stripe plan, else none; no remainder.
  - `app_subscriptions/update` → `refreshShopifyBilling(..., { planChanged: true })` → Task 2's change rule.
  - A redelivered or late `app/uninstalled` (older than the current installation) changes nothing (plan 11 rule, unchanged).
  - Reinstall: the link stays disconnected until relinked (plan 11 ruling F-22), so a reinstalled store gives the account nothing until then.

- [ ] **Step 1: Write failing tests**
  - `disconnecting the billing store in Settings ends the account's Shopify plan and leaves no remainder` (Pro via store A, 3 sites → `getAccountEntitlement` is none; no site deleted; none newly paused).
  - `disconnecting the billing store falls back to the other paying store` (A pro, B starter, 3 sites → Starter; the 2 newest sites paused).
  - `disconnecting the billing store falls back to the Stripe plan`.
  - `uninstalling a store that never paid leaves no remainder`.
  - `a scheduled cancellation keeps the plan until Shopify reports none` (reply active with `cancelAtEndOfCycle: true` → still paid; later reply null → none).
  - `a late uninstall delivery after a reinstall changes nothing`.
  - `a reinstalled store grants nothing until it is relinked`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/connectors` — Expected: any gap FAILS.
- [ ] **Step 3: Implement** the missing follow-ups only.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm test` — Expected: PASS.
- [ ] **Step 5: Commit** `test(shopify): disconnect and cancellation move the account's plan`

### Task 10: Paid remainder after the billing store is uninstalled (model: most capable)

Spec D4 (Edmond's decision): the account keeps its plan until the end of the cycle Shopify already billed, then drops.

**Files:**
- Create: `src/lib/billing/shopify-remainder.ts`
- Modify: `src/lib/connectors/shopify-installation.ts` (`markUninstalled`, `linkShopifyStore` or wherever a link is created), `src/lib/connectors/shopify-webhooks.ts` (`app/uninstalled`, `shop/redact`), `src/lib/billing/shopify-account-plan.ts`, `src/lib/billing/entitlement.ts` (`billedBy.endsAt`), `src/lib/daily/prune.ts` (`shopifyDaily`), `src/components/billing/overview.tsx`, `src/lib/billing/plan-destination.ts` is **not** touched here (Task 11 reads the result)
- Test: `tests/lib/billing/shopify-remainder.test.ts`, `tests/lib/billing/shopify-account-plan.test.ts`, `tests/lib/billing/entitlement.test.ts`, `tests/lib/connectors/shopify-webhooks.test.ts`, `tests/lib/daily/prune.test.ts`, `tests/components/billing-overview.test.tsx`, `tests/lib/queue/apply.test.ts` (all extend except the first)

**Interfaces:**
- Consumes: Task 2's `billingPeriodEnd` column and `shopifyPlanRemainders` table; `fetchActiveSubscription`; `planFromShopifyHandle`; `enforceSiteLimit`; `byBestPlan` (Task 3).
- Produces (`shopify-remainder.ts`):
  - `export const REMAINDER_MAX_MS = 366 * 86_400_000;`
  - `export async function remainderForUninstall(db: Db, shopDomain: string, opts: { now: Date; fetch?: FetchLike }): Promise<{ plan: PlanId; interval: Interval | null; endsAt: Date } | null>` — reads the installation (must be `billingStatus "active"` with a `shopGid`); asks the Partner API once (`fetchActiveSubscription`, no gap claim: the caller is Shopify's signed `app/uninstalled`): an answer with a cycle end → that plan and end; an answer of **null** (Shopify ended it at once) → `null`; an answer without a cycle end, a thrown `ShopifyBillingError`, or the Partner API not configured → the stored `billingPlan` / `billingInterval` / `billingPeriodEnd`. Returns `null` when the end is missing, not after `now`, or more than `REMAINDER_MAX_MS` ahead. Logs a failure as `err.name` + shop only.
  - `export async function grantRemainder(tx: Db, args: { accountId: string; shopDomain: string; shopName: string | null; plan: PlanId; interval: Interval | null; endsAt: Date }): Promise<void>` — upsert on (account, shop).
  - `export async function clearRemaindersForLink(tx: Db, shopDomain: string, accountId: string): Promise<string[]>` — called when a store is linked: deletes **every** remainder for that shop (the other accounts' because one store serves one account at a time; the same account's because the live link replaces it); returns the other account ids so the caller runs `enforceSiteLimit` for each after commit.
  - `export async function sweepEndedRemainders(db: Db, now: Date): Promise<{ ended: number; failed: number }>` — rows with `endsAt <= now`: delete, then `enforceSiteLimit(accountId)`; one account's failure is logged by name and never stops the rest.
  - `export async function redactRemainders(tx: Db, shopDomain: string): Promise<void>` — sets `shopDomain` and `shopName` to null (tier and end date stay).
- Produces (changed behaviour):
  - `markUninstalled(db, shop, at, …)`: before it clears the billing fields, and only when it is really going to mark this installation uninstalled (the existing "delivery older than the installation is ignored" and `onlyIf` guards come first), it finds the account of the store's live link, computes `remainderForUninstall` **outside** the row lock, then inside its transaction calls `grantRemainder` for that account. It then proceeds as today (tokens wiped, `billingStatus none`, interval / flag / cycle end cleared, connection disconnected, auto switches cut). No linked account, or `null` → no remainder.
  - `shopifyPayingStores` / `getShopifyAccountPlan` (`shopify-account-plan.ts`): take `now` (default `new Date()`), and include the account's remainders with `endsAt > now` as entries with `source: "remainder"`, `endsAt`, `siteId: null`, `cancelAtPeriodEnd: true`; live stores have `source: "store"`, `endsAt: null`. Ordered by `byBestPlan`; on equal tier a live store comes before a remainder. `accountShopifyPaidSql()` gains `or exists (select 1 from "shopify_plan_remainders" r where r.account_id = "sites"."account_id" and r.ends_at > now())`.
  - `Entitlement.billedBy` gains `endsAt: Date | null` and `removed: boolean` (true for a remainder). A remainder is `source: "shopify"`: same limits, same house-key rule, and `shopifyWriteAllowed` is true for the account's **other** linked stores.
  - The uninstalled store's own site: nothing new to build. Its connection is `disconnected`, so `connectorForSite` gives the manual connector; a queued `mode: "shopify"` item fails with the existing not-connected copy **before** any token lookup or request; daily checks, audits and article drafts run on the account's entitlement.
  - `shop/redact`: also calls `redactRemainders`.
  - `shopifyDaily` calls `sweepEndedRemainders(db, now)` after the billing sweep and reports its counts.
  - Billing page (`overview.tsx`), entitlement from a remainder: rows Plan, `Paid through Shopify until <date>`, Sites; the line `HUI was removed from <store name, or "your store">. Your plan ends on <date>. To keep it, install HUI in a store again and choose a plan there.`; no "Manage plan in Shopify" button (there is no installed store), no Stripe controls. `startCheckout` already redirects such an account to this page (Task 6, `getShopifyAccountPlan` non-null).

- [ ] **Step 1: Write failing tests**
  - `shopify-remainder.test.ts`:
    - `uninstall of the billing store grants a remainder to the cycle end the Partner API reports` (Pro, cycle end in 20 days → row with plan pro, that `endsAt`, the store's name).
    - `the Partner API says no subscription: no remainder`.
    - `the Partner API fails: the stored cycle end is used`; `no stored cycle end and no answer: no remainder`.
    - `a cycle end in the past, or more than 366 days ahead, grants nothing`.
    - `a store that was not paying grants nothing`; `a paying store linked to no account grants nothing`.
    - `linking the store to another account deletes the first account's remainder and re-applies its site limit`.
    - `relinking the store to the same account removes the remainder` (the live link takes over; with the store unpaid the account then has no Shopify plan).
    - `the sweep deletes ended remainders and re-applies the site limit` (remainder pro ended, Stripe starter still live, 3 sites → row gone, 2 newest sites paused, none deleted); `a remainder that has not ended is left alone`; `one failing account does not stop the sweep`.
    - `redact blanks the store on the remainder and keeps the tier and end date`.
  - `shopify-account-plan.test.ts`: `an unexpired remainder is the account's plan`; `an expired remainder gives nothing` (same row, `now` one second after `endsAt`: no sweep needed); `a live store on the same tier is listed before a remainder`; `a higher live store beats a remainder and a higher remainder beats a lower live store`; `accountShopifyPaidSql is true during a remainder and false after it`.
  - `entitlement.test.ts`: `after the billing store is uninstalled the account keeps Pro until the cycle end` (siteLimit 5, articlesPerSite 20, `billedBy.removed` true, `billedBy.endsAt`); `one second after the cycle end the account has no plan` (and falls to Stripe when a subscription exists); `during a remainder writes to another linked store are allowed`; `the house key rule holds during a remainder`.
  - `shopify-webhooks.test.ts`: `app/uninstalled for the billing store keeps the account's plan until the cycle end` (3 sites, none paused, none deleted; tokens wiped; connection disconnected; installation `billingStatus none`); `a duplicate delivery grants one remainder`; `a delivery older than the installation grants nothing`; `a bad signature grants nothing` (401, no row); `shop/redact keeps the remainder but blanks its store`.
  - `apply.test.ts`: `during a remainder an approved item for the uninstalled store is not applied and Shopify is never called` (no request in `calls`; item `failed` with the not-connected copy).
  - `prune.test.ts`: `the daily Shopify job ends remainders`.
  - `billing-overview.test.tsx`: `a remainder shows the end date, says HUI was removed, and offers neither a Shopify button nor Stripe controls`; `after shop/redact it says "your store"`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/billing tests/lib/connectors tests/lib/daily tests/lib/queue/apply.test.ts tests/components/billing-overview.test.tsx` — Expected: new tests FAIL.
- [ ] **Step 3: Implement.** Keep the Partner API call outside any transaction or row lock (it can take the 20 s timeout). The remainder insert and the uninstall write commit together, so there is never an instant where the account has neither.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm lint && pnpm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(shopify): the account keeps its plan to the end of the billed cycle after the billing store is uninstalled`

### Task 11: Plan links for accounts on the Shopify route

The four paths the App Store requirements pass found (`docs/shopify/app-store-listing.md`, requirement 1.2), plus the two with the same link.

**Files:**
- Create: `src/lib/billing/plan-destination.ts`
- Modify: `src/components/billing/overview.tsx` (line ~113 "Choose a plan"), `src/components/dashboard/add-site-form.tsx` (`no_plan`, `site_limit`) and `src/app/(app)/dashboard/actions.ts` (pass the destination in the notice), `src/components/report/report-view.tsx` (~163 "See what is coming") and its loader `src/components/report/audit-content.tsx`, `src/components/audit-progress.tsx` (~201 "See plans") and the page that renders it, `src/components/site/locked-tab.tsx` / `gated-tab.tsx`, `src/components/site/settings-content.tsx` (~273–275), `src/components/dashboard/dashboard-content.tsx` ("Reactivate")
- Test: `tests/lib/billing/plan-destination.test.ts`, `tests/components/{add-site-form,report,audit-progress}.test.tsx` (extend), `tests/components/billing-overview.test.tsx` (extend), `tests/lib/billing/no-direct-pricing-links.test.ts` (create)

**Interfaces:**
- Consumes: `getShopifyAccountPlan`, `currentAccessSubscription`, `shopifyLinkedSites`, `shopifyPlanPageUrl`, `storeFromPass` (`src/lib/connectors/shopify-link.ts`).
- Produces (`plan-destination.ts`):
  - `export type PlanDestination = { route: "stripe"; href: "/pricing" } | { route: "shopify"; href: string; external: boolean; shopName: string | null }`
  - `export async function planDestination(db: Db, accountId: string, opts?: { passShop?: string | null }): Promise<PlanDestination>` — Shopify route when: the account has a paying store (→ the billing store's plan page); or its plan is a remainder with no installed store (→ `/dashboard/billing`, `external: false`); else it has no Stripe access subscription and a live Shopify-linked site (→ the oldest linked store's plan page); else `opts.passShop` is an installed store (→ that store's plan page). `href` is `shopifyPlanPageUrl(shop)` with `external: true`, or `/dashboard/billing` with `external: false` when the URL cannot be built. Everything else → `{ route: "stripe", href: "/pricing" }`.
  - `export const PLAN_LINK_LABEL = { stripe: { choose: "Choose a plan", see: "See plans", upgrade: "Upgrade to add more" }, shopify: { choose: "Choose a plan in Shopify", see: "Choose a plan in Shopify", upgrade: "Upgrade in Shopify" } } as const`
- Produces (components): each surface takes the destination as a prop from its server parent (client components never compute it) and renders `href` + the label for its `route`; an external link gets `rel="noopener"` and no `target` change. A Stripe subscriber's "Reactivate" → `/dashboard/billing` is unchanged.
  - Add-site form: `AddSiteNotice` gains `plan: { route: "stripe" | "shopify"; href: string }`; `no_plan` and `site_limit` use it (the Agency-through-Shopify message of Task 5 has no link).
  - Report (`report-view.tsx`): `pricingHref` prop replaces the literal `/pricing`; label unchanged ("See what is coming") on the Stripe route, "Choose a plan in Shopify" on the Shopify route. The **public** free-audit report (no session) keeps `/pricing`.
  - Skipped audit (`audit-progress.tsx`): `plansHref` + label props; default stays `/pricing` for signed-out viewers.
  - Billing page, no plan: the "Choose a plan" button uses the destination (Task 6 already replaced it for an account with a linked store; this covers the store-pass case and removes the literal).

- [ ] **Step 1: Write failing tests**
  - `plan-destination.test.ts`: `an account with no store goes to /pricing`; `an account billed by Shopify goes to the billing store's plan page`; `an account on a remainder goes to /dashboard/billing`; `a linked store without a plan goes to that store's plan page`; `a Stripe subscriber with a linked store stays on the Stripe route`; `a store pass alone is enough` (`passShop` of an installed, unlinked store); `a pass for an unknown or uninstalled store is ignored`; `falls back to /dashboard/billing when the app handle is unset`; `the href never contains a query string or a token`.
  - `add-site-form.test.tsx`: `a Shopify-route account's no-plan notice links to Shopify, not to billing or pricing`; `its site-limit notice says Upgrade in Shopify`.
  - `report.test.tsx`: `an unpaid Shopify-linked site's report links to the store's plan page`; `the public report still links to /pricing`.
  - `audit-progress.test.tsx`: `a skipped audit shows Choose a plan in Shopify for a Shopify-route account`.
  - `billing-overview.test.tsx`: `an account with only a store pass sees Choose a plan in Shopify`.
  - `no-direct-pricing-links.test.ts`: `no signed-in component links to /pricing directly` — reads every file under `src/components/{billing,dashboard,report,site,account,app}` and `src/components/audit-progress.tsx`, `src/app/(app)`; fails on a literal `"/pricing"` outside `plan-destination.ts`, with an explicit allow-list (the default prop values for signed-out viewers) that the test prints.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/billing/plan-destination.test.ts tests/lib/billing/no-direct-pricing-links.test.ts tests/components` — Expected: FAIL.
- [ ] **Step 3: Implement.** `redirect("/pricing")` calls inside `src/app/billing/actions.ts` for a Shopify-route account were handled in Task 6; re-check each against `planDestination`.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm lint && pnpm test` — Expected: PASS.
- [ ] **Step 5: Commit** `fix(shopify): plan links lead a Shopify merchant to Shopify's plan page, never to card checkout`

### Task 12: Release (controller + Edmond)

**Files:**
- Modify: `docs/superpowers/specs/2026-12-15-shopify-connector-design.md` (apply the edits listed in the addendum §6), `.env.example` only if a variable was added (none expected)

- [ ] **Step 1:** `pnpm typecheck && pnpm lint && pnpm test && pnpm build` — all green.
- [ ] **Step 2: Whole-change review** against the Review Focus list; `grep -rn "Starter's limits\|billed by Shopify: it is outside\|pays for its own site" src` → no stale comment or copy left.
- [ ] **Step 3: Migration** `pnpm db:migrate` against production **before** any push (three additive columns and one new table; safe under the running code).
- [ ] **Step 4: Deploy** worker (Trigger.dev), then web (push GitHub main only when Edmond says so). Order: migration → worker → web.
- [ ] **Step 5 (Edmond):** create the plans in the Partner Dashboard exactly as in the addendum §8 (names, handles, prices, **no free trial: trial days 0**, free for partners and developers, welcome link `https://huiformula.com/api/shopify/billing/return`, the private $0 `internal` plan). Report the handles Shopify shows.
- [ ] **Step 6 (controller + Edmond), development store:** choose Pro → billing page says "Pro, billed by Shopify in <store>", 5 sites; add a plain site → its first audit runs; apply one fix to the store; change to Starter → at the cycle end (or by the Partner API answer in a test) the newest site pauses; change to Agency → all resume; cancel → the plan ends when Shopify reports none; signed in as a merchant with no plan, click every plan link (Billing, Add a site, an unpaid report, a skipped audit, a locked tab, Settings): each opens Shopify's plan page, none opens `/pricing`; uninstall the billing store → the billing page says "Paid through Shopify until <date>" with the date Shopify shows for the cycle, the other sites keep running and nothing can be applied to the removed store; reinstall and relink → the live plan replaces the remainder. Compare each price on Shopify's plan page with `https://huiformula.com/pricing`. Record the results in the ledger.
- [ ] **Step 7: Commit** `docs(shopify): connector spec follows the account-level plan decision`

## Not in this plan

- Private Shopify plans above 10 sites (for example `agency-20`), and Shopify usage charges for extra sites.
- A remainder after Disconnect in HUI Settings (the store still pays and can be relinked; spec D4).
- Free trials on the Shopify plans (spec D11: none).
- Automatic refunds, for an overlap or within 14 days of buying (Edmond refunds by hand: Stripe, or the Partner Dashboard for Shopify charges).
- Moving a plan from Shopify back to Stripe in one click (the owner cancels in Shopify, then subscribes on the website once no store is linked or the Shopify plan has ended).
- The Founding Agency discount through Shopify.
- App Store listing text, screenshots and the review submission (plan 11 Task 16), apart from the pricing rows in the addendum §8.
