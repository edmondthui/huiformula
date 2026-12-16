# HUI Plan 11b — Shopify plans are HUI account plans Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Revised 2026-12-16** for Edmond's decision D12: HUI's `PLANS` are the only plan definition, and HUI creates the Shopify charge itself through the Billing API. Tasks 1–4 are done (built for the earlier Shopify App Pricing design); Task 5 adjusts them; Tasks 6–15 replace the old Tasks 5–12. **Edmond confirmed the revised decisions on 2026-12-16** (spec status line): manual pricing set by him; Cancel keeps the plan to the end of the paid cycle; every downgrade applies at the end of the current cycle; test charges for development stores, beta list for his live stores; duplicate charge cancelled with a prorated credit; charge names; hand-typed listing pricing. **Amended after the live development-store checks** (ledger "Before executing 2", Ruling R4): the higher tier during a downgrade is kept by a plan remainder, and the Partner API is dropped.

**Goal:** A plan chosen in HUI's own plan picker (Starter, Pro or Agency at the prices in `PLANS`) and paid through a Shopify store becomes the HUI account's plan: its site limit and article allowance cover that store and the account's other sites, exactly as the same tier paid through Stripe. An account has one plan; Shopify or Stripe only collects the money. Agency through Shopify stops at 10 sites. Change, cancel and uninstall move the account's limits the way Stripe changes do.

**Architecture:** `PLANS` in `src/lib/billing/plans.ts` is the only place a price or limit is written. A new charge module turns a tier and interval into an Admin GraphQL `appSubscriptionCreate` call with the store's token, sends the owner to Shopify's `confirmationUrl`, and can cancel a charge. The stored billing state of a store (`shopify_installations.billing_*`) is what the **Admin API** (`currentAppInstallation.activeSubscriptions`) last said; the Partner API is no longer used (it does not report Billing API charges). The account's Shopify plan is derived from its linked stores' active charges and its unexpired plan remainders (Task 3, done), merged with the Stripe mirror (Task 4, done). One HUI plan picker (`/dashboard/billing/plan`) routes to Stripe Checkout or to a Shopify charge by the account's route. A plan remainder keeps a tier to the end of the cycle that was paid for: after a cancel in HUI, after an uninstall, and for the higher tier during a downgrade (Shopify reports the lower charge active at once).

**Tech Stack:** Next.js 16.5 App Router (cacheComponents; read `node_modules/next/dist/docs/app/api-reference/file-conventions/route.md` and the server-actions guide before touching routes or actions), Drizzle + Postgres (PGlite in tests), Trigger.dev v4, Stripe SDK, vitest, pnpm. Shopify Admin GraphQL `2026-10` (`SHOPIFY_API_VERSION`). No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-16-shopify-plan-sync-design.md` (second revision: D12 new; D1, D3, D4, D5, D7, D9, D10 changed). Ledger: `.superpowers/sdd/2026-12-16-hui-plan-11b-shopify-plan-sync/progress.md`.

## Before executing

1. **Done 2026-12-16:** the app's pricing method is "Manual pricing (legacy)" (ledger).
2. **Done 2026-12-16, live on the development store** (ledger "Before executing 2"); the facts the tasks rely on:
   - `appSubscriptionCreate` works with HUI's current scopes and returns `confirmationUrl`; `test: true` is accepted; `shop.plan.partnerDevelopment` is `true` there.
   - The price selection `lineItems { plan { pricingDetails { __typename ... on AppRecurringPricing { interval price { amount currencyCode } } } } }` works; `amount` comes back with one decimal (`"129.0"`).
   - A new charge is `PENDING` with `currentPeriodEnd` null, then `ACTIVE` with `currentPeriodEnd` = approval + 30 days.
   - **A downgrade created with `APPLY_ON_NEXT_BILLING_CYCLE` is `ACTIVE` at once after approval, the old charge `CANCELLED`, and the new charge's `currentPeriodEnd` is the old cycle's end.** Hence Ruling R4 and the paid-through remainder (Tasks 6, 7).
   - Cancel by id with `prorate: false` → `CANCELLED`, `activeSubscriptions` empty.
   - The Partner API answered null for an active Billing API charge → no fallback (Task 7).
   - Still open (record when seen; nothing depends on it): the query parameters Shopify appends to the return link, and whether a live (non-test) deferred downgrade also shows active at once. The rules of Task 7 are correct either way.
3. Re-read `src/lib/billing/{plans,entitlement,site-limit,shopify-billing,shopify-account-plan,checkout,sync,plan-change}.ts`, `src/lib/connectors/{shopify-client,shopify-installation,shopify-webhooks,shopify-links}.ts`, `src/app/api/shopify/billing/return/route.ts`, `src/app/billing/actions.ts`, `src/components/billing/overview.tsx` and adapt names to their current shape.
4. Migration 0023 exists on HEAD and is **not applied to production**. Task 5 regenerates it. If any shared database has run it, tell the controller before Task 5.

## Global Constraints

- **One plan per account; plans never add up.** Two paying stores, or a store plus Stripe, give the higher tier, not more sites.
- **Prices and limits come only from `PLANS`.** The Shopify charge input is built by one function from `PLANS`; no amount, site count or article count is written anywhere else.
- **"Paying" is what Shopify's API last said** (the Admin API with the store's token). URL parameters (`charge_id`, anything else) and webhook payloads grant nothing; an API failure never changes a stored answer.
- **Downgrades wait for the end of the cycle (spec D4):** a lower tier, or the same tier from annual to monthly, is created with `APPLY_ON_NEXT_BILLING_CYCLE`; everything else with `STANDARD`. Shopify reports the lower charge active as soon as it is approved, so HUI keeps the higher tier itself until the old cycle's end with a plan remainder (Ruling R4). That remainder is granted only from values HUI stored from its own earlier Admin API read (old tier, old interval, old cycle end), only when the Admin API shows the charge HUI created as active, and only within `REMAINDER_MAX_MS`. A stored pending subscription id alone grants nothing.
- **Only HUI creates charges, and only one per account:** never a charge in a second store while another store of the account has an active one.
- **A test charge** is created only when Shopify says the store is a development store, and counts only while Shopify still says so. `test` never comes from a form field, URL or environment variable.
- **Writes through the Shopify app** run only while the account's plan is billed through Shopify (active charge or remainder), or the owner is on the beta list. A Stripe plan alone never unlocks them (App Store requirement 1.2).
- **No Stripe checkout, portal or price is offered to an account on the Shopify route** (spec D10). Every plan link in the signed-in app is built by `planDestination`.
- **Nothing is deleted when limits drop:** sites over the limit are paused (newest first, `enforceSiteLimit`). HUI never deletes store content.
- **Paid remainder (spec D4):** after a cancel in HUI, an uninstall of the billing store, or an approved downgrade, the account keeps the tier it paid for until the **stored** cycle end, never longer, and never from a date or tier in a webhook, URL or form. A new remainder never replaces a better unexpired one for the same account and store; an upgrade clears it. Nothing is written to an uninstalled store.
- **Logs carry `err.name`, topic and shop domain only**: never a token, a `confirmationUrl`, a subscription id, a webhook body or an email address.
- **No token reaches client props.** A `confirmationUrl` is used only as a server-side redirect target and is never stored or rendered.
- **Migrations are generated with drizzle-kit** (`pnpm db:generate --name <name>`), never hand-written. Read the generated SQL before committing.
- **Deploy order: migration → worker → web.**
- Tests never touch the network: every fetch is an injected `FetchLike`, Stripe is a fake object; Shopify's Admin API is faked in `tests/helpers/fake-shopify.ts`. Test shop domains look real (`hui-dev-test.myshopify.com`).
- Route handlers export only HTTP method functions. Server actions re-check session and ownership.
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Do not create git branches; do not push.

## Review Focus

1. **A forged or stale "you paid" signal:** the return link with someone else's `shop` or an invented `charge_id`; a webhook body saying `ACTIVE`; a store that pays but is linked to no account or to another account → the caller's account gains nothing. Tasks 3 (done), 7.
2. **The charge equals the website price:** for every tier and interval the `appSubscriptionCreate` variables carry exactly `PLANS`' cents as a decimal USD amount and the right interval. Tasks 5, 6.
3. **No second charge:** an account with an active charge in store A cannot get one in store B (picker, hand-posted action, concurrent posts). Tasks 6, 9.
4. **Test charges:** `test: true` only for a development store; a test charge on a store Shopify no longer calls a development store is not a plan. Tasks 6, 7.
5. **A Stripe-only account with a linked store** → reads run, the site counts toward the Stripe limit, an approved Shopify item is not written. Tasks 4 (done), 8.
6. **Agency and 10 sites:** an eleventh "Add a site" is refused; a Stripe Agency account with more than 10 sites cannot get a Shopify Agency charge without the confirmation, and keeps its sites until the Stripe subscription ends. Tasks 5, 8, 9.
7. **A Shopify-route account never reaches Stripe:** every plan link, and a hand-posted pricing form. Tasks 9, 14.
8. **The overlap step never ends a Stripe plan it should keep.** Task 11.
9. **A waiting downgrade:** after approval Shopify says the lower charge is active; the account must keep the higher tier, its sites and its allowance until the old cycle's end and not a second longer, then drop and pause the newest sites. The remainder that does this cannot be minted by: an unapproved or declined change, a pending id that is not the active charge, a forged return link or webhook, an upgrade, a change that is not a downgrade, a store that was not paying, or an end date that is missing, past or more than 366 days ahead. An upgrade during the wait clears it; Cancel plan and uninstall keep it to the same date; the lower charge never outlives a Cancel. Tasks 6, 7, 10, 13.
10. **Cancel and uninstall:** the plan lasts to the stored cycle end and not a second longer; a remainder cannot be minted from a forged webhook, an unknown end date or a store that was not paying; nothing is written to an uninstalled store; one store never carries two accounts. Task 13.
11. **A charge HUI does not recognise** (old name, price changed since) → price match, else Starter, never Agency and never "no plan". Task 5.

---

## Done (built before the D12 revision)

- [x] **Task 1 — `04b5209`** `feat(billing): Shopify plan handles map to HUI tiers`. `plans.ts`: `SHOPIFY_PLAN_HANDLES`, `planFromShopifyHandle`, `isKnownShopifyHandle`, `PLAN_RANK`, `shopifySiteLimit`, `shopifyListingPlans`. *Kept:* `PLAN_RANK`, `shopifySiteLimit`, `shopifyListingPlans`. *Replaced in Task 5:* the handle map and its two functions.
- [x] **Task 2 — `2ac8dfb`** `feat(shopify): keep the plan's interval, scheduled cancellation and cycle end; tier changes re-apply limits`. Migration 0023; `refreshShopifyBilling` stores interval, cancel flag and cycle end from the Partner API and re-applies limits on a tier change. *Kept:* the change rule, the attempt claim and gaps, `shopify_plan_remainders`, `billing_interval`, `billing_period_end`. *Changed in Tasks 5 and 7:* migration regenerated; the source becomes the Admin API.
- [x] **Task 3 — `f4a166b`** `feat(billing): derive the account's plan from its paying Shopify stores`. `shopify-account-plan.ts`. *Kept as is,* except that the tier is read from the stored tier (Task 5) and remainders are added (Task 13).
- [x] **Task 4 — `dc3d357`** `feat(billing): one plan per account, from Shopify or Stripe`. `entitlement.ts` merge, `shopifyWriteAllowed`, house key rule. *Changed in Task 5:* the tie rule.

Open items carried from the ledger into the tasks below: the `it.todo` at `tests/lib/billing/shopify-billing.test.ts:307` and the one site-limit `it.todo` under ruling R1 (Task 8); parked minors (Task 5); `byBestPlan` live-before-remainder and the null-shop unique index (Task 13); `shopifyLinkedSites().planActive` (Task 10).

---

### Task 5: Follow-ups to Tasks 1–4: charge catalog, schema, tie rule

> Built at `78fb519` (review fixes in progress). Its `billing_pending_plan` / `billing_pending_interval` columns are dropped again in Task 7; the text below is as dispatched.

**Files:**
- Modify: `src/lib/billing/plans.ts`, `src/lib/db/schema.ts`, `src/lib/billing/shopify-account-plan.ts`, `src/lib/billing/entitlement.ts`, `src/lib/billing/shopify-billing.ts` (only what stops compiling; the source switch is Task 7)
- Regenerate: `drizzle/0023_shopify_plan_sync.sql` and its snapshot and journal entry (delete the three, then `pnpm db:generate --name shopify_plan_sync`)
- Test: `tests/lib/billing/{plans,shopify-account-plan,entitlement,shopify-billing}.test.ts` (extend or adjust)

**Interfaces:**
- Produces (`plans.ts`):
  - `export type ShopifyChargeInterval = "EVERY_30_DAYS" | "ANNUAL";`
  - `export function isShopifyDowngrade(from: { plan: PlanId; interval: Interval | null }, to: { plan: PlanId; interval: Interval }): boolean` — true when `PLAN_RANK[to.plan] < PLAN_RANK[from.plan]`, or the tiers are equal and the change is year → month. Everything else (including an unknown current interval) is not a downgrade.
  - `export function shopifyChargeFor(plan: PlanId, interval: Interval): { name: string; amount: string; currencyCode: "USD"; interval: ShopifyChargeInterval }` — name `HUI <PLANS[plan].name>` plus ` (annual)` for `"year"`; `amount` = cents / 100 with two decimals (`"129.00"`, `"1290.00"`); month → `EVERY_30_DAYS`, year → `ANNUAL`.
  - `export function planFromShopifyCharge(c: { name: string | null; amount: string | null; interval: string | null }): { plan: PlanId; interval: Interval | null; known: boolean }` — name match first (case and surrounding spaces ignored, with or without ` (annual)`); else amount (compared as a number of cents) and interval equal to a `PLANS` price; else `{ plan: "starter", known: false }`. Interval from `EVERY_30_DAYS` / `ANNUAL`, else null.
  - Delete `SHOPIFY_PLAN_HANDLES`, `planFromShopifyHandle`, `isKnownShopifyHandle`. Keep `PLAN_RANK`, `shopifySiteLimit`, `shopifyListingPlans`.
- Produces (schema, `shopifyInstallations`): `+ billingSubscriptionId: text("billing_subscription_id")` (nullable), `+ billingTest: boolean("billing_test").notNull().default(false)`, `+ billingPendingSubscriptionId: text("billing_pending_subscription_id")`, `+ billingPendingPlan: text("billing_pending_plan").$type<PlanId>()`, `+ billingPendingInterval: text("billing_pending_interval").$type<Interval>()` (all nullable); **remove** `billingCancelAtPeriodEnd`. `billingPlan` now stores a `PlanId`. `shopifyPlanRemainders` unchanged.
- Produces (`shopify-account-plan.ts`): `plan` is the stored tier (`PLAN_RANK` lookup with an unknown value read as `"starter"`); `cancelAtPeriodEnd` is `false` for a live store (Task 13 sets it for remainders); `ShopifyPayingStore` gains `test: boolean` from `billingTest` (the paying condition is unchanged: Task 7 never stores a test charge as active for a store that is not a development store).
- Produces (`entitlement.ts`, tie rule, spec D2): Stripe and Shopify of **equal tier** both live → `source: "shopify"`, `billedBy` set, but `siteLimit` = the Stripe plan's (`siteLimit(sub.plan)`, null for Agency) while the Stripe access subscription exists. Shopify tier higher → Shopify limits. Stripe tier higher → unchanged.
- Parked minors from the ledger, done here: `plans.test.ts` cases for `constructor`, `__proto__`, `toString` as charge names; the duplicated status list in `shopify-account-plan.ts` becomes one constant; split the combined negative SQL test.

- [ ] **Step 1: Write failing tests**
  - `plans.test.ts`: `the charge for each tier and interval comes from PLANS` (six cases; exact `{ name, amount, currencyCode, interval }`, and `Number(amount) * 100 === PLANS[id].monthlyCents | annualCents`); `a charge maps back to its tier and interval` (round trip for all six); `an old price still maps by name` (`HUI Pro`, amount `"99.00"` → pro, known); `an unknown name maps by price` (`"Legacy"`, `"279.00"`, `EVERY_30_DAYS` → agency); `an unknown charge is Starter and not known` (`"Enterprise"`, `"999.00"`; null name; `"constructor"`, `"__proto__"`, `"toString"`); `amount "129.0" and "129" equal "129.00"`; `a lower tier at any interval and the same tier from annual to monthly are downgrades; a higher tier, monthly to annual and the same plan are not` (table over all pairs).
  - `entitlement.test.ts`: `equal tiers: billed by Shopify with the Stripe site limit while Stripe lives` (Stripe agency + Shopify agency → source shopify, `siteLimit` null); `after the Stripe subscription ends the limit is 10`; `Shopify Agency over Stripe Pro has a limit of 10`.
  - `shopify-account-plan.test.ts`: fixtures store tiers, not handles; `an unknown stored tier counts as Starter`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/billing` — Expected: new tests FAIL.
- [ ] **Step 3: Implement**, regenerate the migration. Read the SQL: `ADD COLUMN` for `billing_interval`, `billing_period_end`, `billing_subscription_id`, `billing_test`, `billing_pending_subscription_id`, `billing_pending_plan`, `billing_pending_interval` on `shopify_installations`; `CREATE TABLE "shopify_plan_remainders"` with its two indexes; no `billing_cancel_at_period_end`; the journal has one `0023` entry, later than `0022`'s.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm vitest run tests/lib` — Expected: PASS. `grep -rn "planFromShopifyHandle\|SHOPIFY_PLAN_HANDLES\|billingCancelAtPeriodEnd" src tests` → no hits.
- [ ] **Step 5: Commit** `refactor(billing): Shopify charges are built from PLANS; schema for charge ids and test charges`

### Task 6: The Shopify charge module (model: most capable)

**Files:**
- Create: `src/lib/billing/shopify-charge.ts`
- Modify: `tests/helpers/fake-shopify.ts` (Admin API fake: `appSubscriptionCreate`, `appSubscriptionCancel`, `currentAppInstallation`, `shop.plan`)
- Test: `tests/lib/billing/shopify-charge.test.ts`

**Interfaces:**
- Consumes: `shopifyChargeFor`, `planFromShopifyCharge` (Task 5); the store client and token helpers of plan 11 (`shopifyClient`, the installation's token access in `shopify-installation.ts`); `getShopifyAccountPlan`; `liveShopifyLink`; `appBase`-style origin from `shopify-routes.ts`.
- Produces:
  - `export class ShopifyChargeError extends Error` (fixed copy only; `name = "ShopifyChargeError"`), with `code: "not_linked" | "not_installed" | "other_store_billed" | "confirm_pause_required" | "refused" | "unavailable"`.
  - `export interface ShopifyCharge { id: string; plan: PlanId; interval: Interval | null; known: boolean; test: boolean; periodEnd: Date | null }`
  - `export async function readShopifyCharge(db: Db, shopDomain: string, deps?: { fetch?: FetchLike }): Promise<{ charge: ShopifyCharge | null; developmentStore: boolean }>` — one Admin API request (the D12 query). `charge` = the first subscription with `status === "ACTIVE"` mapped by `planFromShopifyCharge`; a test charge on a store that is **not** a development store → `charge: null`. Any HTTP, GraphQL or shape error throws `ShopifyChargeError("unavailable")`; never returns null on an error.
  - `export async function createShopifyCharge(db: Db, args: { accountId: string; shopDomain: string; plan: PlanId; interval: Interval; confirmPause?: boolean; origin: string }, deps?: { fetch?: FetchLike; now?: Date }): Promise<{ confirmationUrl: string }>` — in order: the store has a live link to a site of `accountId` and an installation in `active` (`not_linked` / `not_installed`); under the advisory lock `shopify-charge:<accountId>`: the account's billing store, if any, is this store (`other_store_billed`); when `plan === "agency"` and the account has more than `PLANS.agency.includedSites` unpaused sites, `confirmPause === true` (`confirm_pause_required`); read `shop.plan.partnerDevelopment`; call `appSubscriptionCreate` with `shopifyChargeFor(plan, interval)`, `returnUrl: <origin>/api/shopify/billing/return?shop=<shop>`, `replacementBehavior`: `"APPLY_ON_NEXT_BILLING_CYCLE"` when the store has a stored active charge and `isShopifyDowngrade(stored, requested)`, else `"STANDARD"`; `test: <partnerDevelopment>`, no `trialDays`. `userErrors` non-empty or no `confirmationUrl` → `refused`. The URL must be `https:` on `admin.shopify.com` or the store's own myshopify host, else `refused`. When the store already has an active charge (any change of plan), the created subscription's id is written to `billing_pending_subscription_id`, replacing an earlier pending id (whose subscription is cancelled first, best effort, **only if it is not the store's active charge**); a first charge writes nothing. No remainder is granted here: the merchant has not approved anything yet (Task 7 grants it). Choosing the plan the store already has is refused before any request (`refused`).
  - `export async function cancelShopifyCharge(db: Db, shopDomain: string, opts: { prorate: boolean }, deps?): Promise<void>` — reads the stored `billingSubscriptionId`; `appSubscriptionCancel(id, prorate)`; `userErrors` → `refused`. Does not touch the stored state (the caller refreshes).

- [ ] **Step 1: Write failing tests**
  - `creates the charge with the PLANS price and returns Shopify's confirmation URL` (Pro, year → recorded variables `name "HUI Pro (annual)"`, amount `"1290.00"`, `USD`, `ANNUAL`, `returnUrl` ending `/api/shopify/billing/return?shop=hui-dev-test.myshopify.com`, `replacementBehavior "STANDARD"`, no `trialDays`).
  - `a downgrade is created to start at the next billing cycle` (stored Pro monthly → Starter monthly, Pro annual → Starter annual, Pro annual → Pro monthly: `APPLY_ON_NEXT_BILLING_CYCLE`); `an upgrade and a first charge use STANDARD` (Starter → Pro, Pro monthly → Pro annual, no stored charge).
  - `a change of plan records the pending subscription id only and grants nothing` (the stored tier, status and site pauses are unchanged; no remainder row); `a first charge records no pending change`; `a second change replaces the pending one and cancels its subscription`; `a pending id that is the active charge is never cancelled`; `choosing the current plan makes no request`.
  - `a development store gets a test charge and a live store does not`.
  - `refuses a store linked to another account`; `refuses an uninstalled store`; `refuses a store with a disconnected link` (no request in the fake's calls).
  - `refuses a second store while another store of the account has an active charge`; `allows a new charge in the billing store itself (a change of plan)`; `two concurrent posts for two stores create one charge`.
  - `Agency for an account with 12 active sites needs the confirmation` (without → `confirm_pause_required`, no request; with → created).
  - `a userErrors reply is refused with fixed copy` (the Shopify message is not in the thrown text); `a confirmation URL on another host is refused`.
  - `readShopifyCharge maps an active charge to its tier, interval, cycle end and id` (amount `"129.0"`, as Shopify returns it); `PENDING, DECLINED, EXPIRED, CANCELLED and FROZEN are not a charge`; `a test charge on a store that is not a development store is not a charge`; `an HTTP error throws and is not read as no charge`.
  - `cancel sends the stored subscription id and the prorate flag`.
  - `no token, subscription id or confirmation URL appears in a thrown message or a log` (spy on `console.*`).
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/billing/shopify-charge.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same test and `pnpm typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(shopify): create, read and cancel a store's HUI charge through the Billing API`

### Task 7: Stored state follows the Admin API; the tier kept during a downgrade; return link and webhook (model: most capable)

**Files:**
- Create: `src/lib/billing/shopify-remainder.ts` (the part needed here; Task 13 extends it)
- Modify: `src/lib/billing/shopify-billing.ts` (`refreshShopifyBilling`, the sweep, the header comment; **delete** `fetchActiveSubscription`, `shopifyPartner`, `ShopifyPlan`, the Partner query and the interim `tierOfPartnerHandle` of Task 5), `src/lib/billing/shopify-account-plan.ts`, `src/lib/db/schema.ts`, `src/app/api/shopify/billing/return/route.ts`, `src/lib/connectors/shopify-webhooks.ts` (only if the `app_subscriptions/update` handler needs a change), `tests/helpers/fake-shopify.ts` (drop the Partner API fake), `.env.example` (the Partner API variables go, unless something else still reads them: grep first)
- Regenerate: `drizzle/0023_shopify_plan_sync.sql`, snapshot and journal entry (still unapplied in production): `billing_pending_plan` and `billing_pending_interval` are removed
- Test: `tests/lib/billing/{shopify-billing,shopify-remainder,shopify-account-plan,entitlement}.test.ts`, `tests/app/shopify-billing-return.test.ts`, `tests/lib/connectors/shopify-webhooks.test.ts` (extend; rewrite or delete the Partner API cases)

**Interfaces:**
- Consumes: `readShopifyCharge` (Task 6), `isShopifyDowngrade`, `PLAN_RANK` (Task 5), `liveShopifyLink`.
- Produces (`shopify-remainder.ts`):
  - `export const REMAINDER_MAX_MS = 366 * 86_400_000;`
  - `export function remainderFromStored(row: { billingStatus: string; billingPlan: string | null; billingInterval: Interval | null; billingPeriodEnd: Date | null }, now: Date): { plan: PlanId; interval: Interval | null; endsAt: Date } | null` — pure; null unless status `active`, a known tier, and an end after `now` and at most `REMAINDER_MAX_MS` ahead.
  - `export async function grantRemainder(tx: Db, args: { accountId: string; shopDomain: string; shopName: string | null; plan: PlanId; interval: Interval | null; endsAt: Date }, now: Date): Promise<void>` — upsert on (account, shop), **keeping the better**: an existing row that has not ended and has a higher `PLAN_RANK` is left as it is; otherwise the row is replaced.
  - `export async function clearRemaindersForAccount(tx: Db, accountId: string): Promise<void>`.
- Produces (`shopify-account-plan.ts`, moved here from Task 13): `shopifyPayingStores` / `getShopifyAccountPlan` take `now` (default `new Date()`) and include the account's remainders with `endsAt > now` as entries with `source: "remainder"`, `siteId: null`, `endsAt`, `cancelAtPeriodEnd: true`; live stores have `source: "store"`, `endsAt: null`. `byBestPlan`: on an equal tier a live store comes before a remainder. `accountShopifyPaidSql()` gains `or exists (select 1 from "shopify_plan_remainders" r where r.account_id = "sites"."account_id" and r.ends_at > now())`. `getShopifyAccountPlan` also returns `changesTo: { plan: PlanId; interval: Interval | null; on: Date } | null`: set when the best entry is a remainder and the **same shop** has a live active charge that is a downgrade from it (`isShopifyDowngrade`); it carries that charge's tier and interval and the remainder's end.
- Produces (`refreshShopifyBilling`, same signature and return type):
  - Installation `active`: `readShopifyCharge`. A charge → `billingStatus "active"`, `billingPlan` (tier), `billingInterval`, `billingPeriodEnd`, `billingSubscriptionId`, `billingTest`. No charge → `"none"` and the five fields cleared. `ShopifyChargeError` → the stored row stands.
  - Installation `error`: the stored row stands and no request is made (no Partner API).
  - **When the active subscription id differs from the stored one**, before the new fields are written and in the same transaction, for the account of the store's live link:
    - it equals `billingPendingSubscriptionId` **and** `isShopifyDowngrade(stored, new)` **and** `remainderFromStored(storedRow, now)` is non-null → `grantRemainder` with the **stored** tier, interval and cycle end (the paid-through tier);
    - otherwise (an upgrade, a same-tier monthly → annual change, a first charge, a charge HUI has no pending id for) → `clearRemaindersForAccount`.

    Then `billingPendingSubscriptionId` is cleared. An unchanged subscription id touches no remainder.
  - A stored pending id that is not the active charge: left alone (the merchant may still approve); it is cleared when Task 6 replaces it or when the active id changes.
  - "Changed" = status or **effective** tier differs → `afterBillingChange` (Task 2's rule): after a downgrade the account's effective tier is unchanged (the remainder), so no site is paused then; it is paused when the remainder ends (Task 13's sweep).
  - `known: false` logs once per write `shopify charge not recognised <shop>` (no name, no amount). The attempt claim, the minimum gap, the stale age and the sweep limit are unchanged.
- Produces (return route): unchanged contract. Reads only `shop`; ignores every other parameter; refreshes with `maxAgeMs: 0`; then, when `isBillingConfigured()`, calls `settleBillingOverlap` best effort (Task 11 adds the function; leave a `TODO(Task 11)` until then); redirects a signed-in owner to `/dashboard/billing?plan=checked`, anyone else to the link page as today. Update the doc comment.
- Produces (webhook): `app_subscriptions/update` → `refreshShopifyBilling(..., { planChanged: true })`; the payload's status is never read.

- [ ] **Step 1: Write failing tests**
  - `shopify-billing.test.ts`: `stores the tier, interval, cycle end, subscription id and test flag from the Admin API`; `no active charge clears them`; `an Admin API failure keeps the stored answer`; `a store in error keeps its stored answer and no request is made`; `an unrecognised charge is Starter and is logged with the shop only`; `a tier change with the same status re-applies the site limit` (enable in Task 8 if it depends on the count change; note it).
  - Downgrade (stored: Pro monthly, subscription A, cycle end in 20 days, pending id B; Admin API now: B active, Starter, same cycle end): `an approved downgrade stores the Starter charge and grants a Pro remainder to the old cycle end`; `the account stays Pro with 5 sites and no site is paused`; `one second after the old cycle end the account is Starter` (`getAccountEntitlement` with `now`); `annual to monthly on the same tier grants the annual plan's remainder to the year's end`.
  - Not minted: `a pending id that is not the active charge grants nothing`; `an active charge HUI has no pending id for grants nothing and clears remainders`; `an upgrade grants nothing and clears an existing remainder` (Starter → Pro while a Pro remainder waits → remainder gone, account Pro from the charge); `a downgrade with no stored cycle end, one in the past, or one more than 366 days ahead grants nothing`; `a store linked to no account grants nothing`; `a second downgrade keeps the better remainder` (Agency → Pro → Starter: the remainder stays Agency to its end); `a repeat refresh with the same subscription id leaves the remainder alone`.
  - `shopify-remainder.test.ts`: `grantRemainder keeps a better unexpired row and replaces a worse or ended one`; the `remainderFromStored` guards (status, tier, end).
  - `shopify-account-plan.test.ts`: `an unexpired remainder is the account's plan`; `an expired remainder gives nothing` (no sweep needed); `a live store on the same tier comes before a remainder`; `a remainder above the same store's live charge reports changesTo with the charge's tier and the remainder's end`; `no changesTo for a remainder of another or an uninstalled store`; `accountShopifyPaidSql is true during a remainder and false after it`.
  - `entitlement.test.ts`: `during a waiting downgrade the entitlement is the higher tier, billed through Shopify, and writes are allowed`.
  - Return route: `charge_id and an invented plan change nothing: only the Admin API answer is stored`; `someone else's shop gives the caller nothing`; `an unknown or uninstalled shop goes to the dashboard without a request`; `two calls inside the gap make one request`.
  - Webhook: `a body that says ACTIVE grants nothing when the Admin API says none`; `a body naming a higher tier or a later end date changes neither the tier nor a remainder`; `a bad signature is refused and no request is made`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/billing tests/app/shopify-billing-return.test.ts tests/lib/connectors/shopify-webhooks.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement**; regenerate the migration and read the SQL (no `billing_pending_plan`, no `billing_pending_interval`; one `0023` journal entry). `grep -rn "partners.shopify.com\|fetchActiveSubscription\|SHOPIFY_PARTNER_\|tierOfPartnerHandle" src tests` → no hits (keep `SHOPIFY_APP_HANDLE` only if still read elsewhere).
- [ ] **Step 4: Run** `pnpm typecheck && pnpm vitest run tests/lib tests/app` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(shopify): a store's plan is what the Admin API reports; a downgrade keeps the paid tier to the end of its cycle`

### Task 8: Every site counts; Agency through Shopify stops at 10 (model: most capable)

**Files:**
- Modify: `src/lib/billing/site-limit.ts`, `src/lib/billing/checkout.ts` (`activeSiteCount`), `src/lib/dashboard/add-site.ts`, `src/app/(app)/dashboard/actions.ts`, `src/components/dashboard/add-site-form.tsx`, `src/app/(app)/shopify/link/actions.ts`
- Test: `tests/lib/billing/site-limit.test.ts`, `tests/lib/billing/checkout.test.ts`, `tests/lib/dashboard/add-site.test.ts`, `tests/components/add-site-form.test.tsx`, `tests/lib/billing/shopify-billing.test.ts`

**Interfaces:**
- Produces (`site-limit.ts`): delete `shopifyLinkedSite` and every use (`enforceSiteLimit`, `syncAgencyExtraSites`, `sweepAgencyExtraSites`, `activeSiteCount`, `addSite`). All sites counted, oldest first. `syncAgencyExtraSites` stays a no-op without a Stripe access subscription.
- Produces (`add-site.ts`): denied `site_limit` gains `billedBy: "shopify" | "stripe"`. `billedExtra` only for `source === "subscription"` with `siteLimit === null`; with the Task 5 tie rule a Stripe-Agency-plus-Shopify-Agency account has `siteLimit === null` and `source === "shopify"`: it adds the site without a confirm dialog and the Stripe extra-site sync still runs while the Stripe subscription lives. `viaShopify`: a store's site is always added; the caller runs `enforceSiteLimit`.
- Produces (`add-site-form.tsx`): Shopify, Agency: `"Your Agency plan is billed through Shopify and covers 10 sites. Pause or remove a site to add another. Need more than 10? Email hello@huiformula.com."` Shopify, other tiers: `"Your plan includes N site(s). Upgrade to add more."` linking to `/dashboard/billing/plan`.
- Produces (`shopify/link/actions.ts`): after linking, `enforceSiteLimit`; then redirect to Settings (`?shopify=connected`) when `shopifyWriteAllowed`; else `{ choosePlan: { siteId, reason: "no_plan" | "move_from_stripe" } }` (no URL: the page links to the picker).
- Follow-up to Task 4 (review item 2): `afterShopifyLinkChange` starts first audits only when a link was **added**, not on unlink.

- [ ] **Step 1: Write failing tests**
  - `site-limit.test.ts`: `a Shopify-linked site counts toward the Stripe plan's site limit`; `a downgrade pauses the newest sites and an upgrade resumes them`; `losing the Shopify plan pauses nothing`; `an account billed by Shopify Agency makes no Stripe call`. Rewrite or delete the `it.todo` left under ruling R1.
  - `checkout.test.ts`: `activeSiteCount counts Shopify-linked sites`.
  - `add-site.test.ts`: `Agency billed by Shopify refuses an eleventh site and never asks to confirm an extra site`; `Pro billed by Shopify adds a WordPress site as its second site and queues its audit`; `Stripe Agency still asks to confirm the eleventh site`; `a store's site is added even at the limit`; `an eleventh linked store is added paused`.
  - `add-site-form.test.tsx`: `shows the Shopify Agency limit message with the support address`; `the upgrade link goes to the plan picker`.
  - `shopify-billing.test.ts`: enable the `it.todo` at line ~307; `a Stripe-paying account linking its first store gets that site's first audit once` (review item 2); `unlinking a store starts no audit`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/billing tests/lib/dashboard/add-site.test.ts tests/components/add-site-form.test.tsx` — Expected: FAIL.
- [ ] **Step 3: Implement.** `grep -rn "shopifyLinkedSite\b" src` → no hits; `grep -rn "it.todo" tests/lib/billing` → none left from this plan.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(billing): Shopify-linked sites count toward the plan; Agency through Shopify stops at 10 sites`

### Task 9: Choosing a plan routes to Stripe or to a Shopify charge (model: most capable)

**Files:**
- Create: `src/lib/billing/plan-route.ts`
- Modify: `src/app/billing/actions.ts` (`startCheckout`, `changePlan`, `openBillingPortal`; new `choosePlan`)
- Test: `tests/lib/billing/plan-route.test.ts`, `tests/app/billing-actions.test.ts`

**Interfaces:**
- Consumes: `getShopifyAccountPlan`, `currentAccessSubscription`, `shopifyLinkedSites`, `createShopifyCharge`, `ShopifyChargeError`.
- Produces (`plan-route.ts`):
  - `export type PlanRoute = { via: "stripe" } | { via: "shopify"; stores: { shopDomain: string; shopName: string | null }[]; billingShop: string | null; hasStripe: boolean }`
  - `export async function planRoute(db: Db, accountId: string): Promise<PlanRoute>` — Shopify when the account has a Shopify plan (charge or, from Task 13, remainder), or a live Shopify-linked site with an installed store and no Stripe access subscription, or (the move, spec D2) a Stripe access subscription **and** a live Shopify-linked site when the caller asks to move (`choosePlan` passes `move: true`). `stores` = installed, linked stores, the one linked first first; `billingShop` = the billing store if any. Otherwise Stripe.
- Produces (`actions.ts`):
  - `choosePlan(formData)`: fields `plan`, `interval`, optional `shop`, `confirmPause`, `move`. Session and verified-email checks first. Stripe route → the existing `startCheckout` / `changePlan` path. Shopify route → target store = `billingShop`, else `shop` if it is one of `stores`, else the only store, else a `needs_store` result; `createShopifyCharge` → `redirect(confirmationUrl)`. `ShopifyChargeError` → a result `{ error: code }` with fixed copy per code. A `shop` not in `stores` is ignored, never trusted.
  - `startCheckout` (the public pricing form): **before any Stripe call**, when `planRoute` is Shopify → `redirect("/dashboard/billing/plan?plan=<plan>&interval=<interval>")` (both validated against `PLANS` and the two intervals; anything else dropped).
  - `changePlan`, `openBillingPortal`: unchanged for an account with a Stripe customer; an account with no Stripe customer → `redirect("/dashboard/billing")`.

- [ ] **Step 1: Write failing tests**
  - `plan-route.test.ts`: `no store: Stripe`; `a linked store and no Stripe plan: Shopify`; `an account billed through Shopify: Shopify with its billing store`; `a Stripe subscriber with a linked store: Stripe, and Shopify when moving`; `an uninstalled or unlinked store does not count`.
  - `billing-actions.test.ts`: `a Shopify-route account choosing Pro is sent to Shopify's confirmation URL and Stripe is never called` (Stripe fake throws on any call); `a Stripe-route account reaches Checkout as before`; `a posted shop that is not the account's is ignored`; `with a billing store the charge goes to that store whatever shop is posted`; `two linked stores and no choice asks which store`; `Agency over 10 sites returns confirm_pause_required until confirmPause is posted`; `startCheckout makes no Stripe call for a Shopify-route account and redirects to the picker`; `a Stripe subscriber with a linked store still reaches the portal`; `an invalid plan or interval is rejected before any request`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/billing/plan-route.test.ts tests/app/billing-actions.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm typecheck && pnpm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(billing): one choose-plan action routes to Stripe Checkout or a Shopify charge`

### Task 10: The plan picker and the billing page

**Files:**
- Create: `src/app/(app)/dashboard/billing/plan/page.tsx`, `src/components/billing/plan-picker.tsx`
- Modify: `src/components/billing/overview.tsx`, `src/lib/connectors/shopify-links.ts` (`planActive`), `src/components/site/shopify-plan.tsx` (copy constants; the Shopify plan-page link goes)
- Test: `tests/components/plan-picker.test.tsx`, `tests/components/billing-overview.test.tsx`

**Interfaces:**
- Produces (picker page, signed-in): server component reads `planRoute`, the entitlement and the active site count; renders `PlanPicker` with props `{ route: "stripe" | "shopify"; plans: { id, name, monthlyUsd, yearlyUsd, sites, articlesPerSite }[] (from PLANS); current: { plan, interval } | null; stores: { shopDomain, shopName }[]; billingShopName: string | null; pauseWarning: { count: number; date: string | null } | null; preselect: { plan, interval } | null }`. No token, gid or subscription id in props.
  - Stripe route: the same choices as `/pricing` for a signed-in account (Agency shows "+$19 per extra site").
  - Shopify route: Agency shows "10 sites"; no extra-site line; no done-for-you offer; under the button: `You approve the charge in Shopify. It appears on your Shopify bill.`; with a billing store: `Billed through Shopify in <store>`; with several stores and none billing: a "Bill through" select; choosing a downgrade (`isShopifyDowngrade` against `current`): `Your plan changes at the end of the cycle you have paid for. Until then you keep <current tier>.`; with `changesTo` set: `Your plan changes to <Tier> on <date>. Choosing another plan replaces that change.`; during a remainder: `Your current plan runs until <date>. A new plan starts, and is charged, today.`; `pauseWarning` → the confirmation checkbox `I understand my N newest sites will pause when my card plan ends on <date>.`; moving from Stripe: `Your card plan then ends at the end of its period.` and, with the founding discount, `Your founding discount does not carry over.`
  - An account with only a store pass (no linked store) is redirected to the link page.
- Produces (`overview.tsx`), replacing the per-store "Shopify stores" card:
  - **Billed through Shopify:** rows Plan, Billed (`Monthly` / `Annual`), `Billed through Shopify in <shop name or domain>`, Sites (`N of L`), `Renews <date>`, or, when `getShopifyAccountPlan(...).changesTo` is set (Task 7), **`Changes to <Tier> on <date>`** (with `, billed monthly` / `, billed annually` when the interval changes): the Plan row then shows the higher tier (the remainder's), and Change plan and Cancel plan stay available; `Test charge: this development store is not billed.` when `billingTest`; buttons **Change plan** (→ picker) and **Cancel plan** (Task 13 wires the action; until then the button is absent). No Stripe controls, no `/pricing` link.
  - **Another store with a charge** (`others.length > 0`): `You are paying for HUI in more than one store. One plan covers your whole account.` and per store **Cancel this store's charge** (Task 13).
  - **Stripe subscription and a Shopify charge both live:** the Stripe card as today plus `Your plan is also billed through Shopify in <store>. Your card plan ends on <date>.` or, when the Stripe plan is higher, `You have two plans. Keep one.`
  - **No plan, on the Shopify route:** `Choose a plan` → picker.
- Follow-up to Task 4 (review item 3): `shopifyLinkedSites().planActive` requires an installation status of `active` or `error` and a counted charge (same rule as `shopifyPayingStores`); the billing page uses it for display only.

- [ ] **Step 1: Write failing tests**
  - `plan-picker.test.tsx`: `shows the three plans at PLANS prices for both intervals`; `Shopify route: Agency says 10 sites and there is no extra-site price and no done-for-you offer`; `Stripe route shows the extra-site price`; `asks which store only when there are several and none is billing`; `shows the pause confirmation for Agency over 10 sites`; `a downgrade choice says the plan changes at the end of the paid cycle and an upgrade choice does not`; `the serialized props contain no shpat_, no gid:// and no confirmation URL`.
  - `billing-overview.test.tsx`: `shows Billed through Shopify in the store with Change plan and no Stripe controls`; `marks a test charge`; `a waiting downgrade shows Changes to Starter on the cycle end date, keeps Pro as the plan and still counts sites against Pro`; `no Changes line for an unapproved pending change, or for a remainder left by a cancel or an uninstall`; `lists a second store with a charge`; `shows both plans when Stripe and Shopify are live`; `a Shopify-route account without a plan links to the picker, not to /pricing`; `an uninstalled store's stale active status is not shown as a plan`.
- [ ] **Step 2: Run** `pnpm vitest run tests/components/plan-picker.test.tsx tests/components/billing-overview.test.tsx` — Expected: FAIL.
- [ ] **Step 3: Implement.** Copy in the plain voice of the WordPress card; no em dashes.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm lint && pnpm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(billing): HUI's plan picker and the billing page for plans billed through Shopify`

### Task 11: End an overlapping Stripe plan when the plan moved to Shopify

**Files:**
- Create: `src/lib/billing/overlap.ts`
- Modify: `src/trigger/daily-loop-dispatch.ts` (sweep next to `sweepExtraSites`), `src/app/api/shopify/billing/return/route.ts` (best-effort call after the refresh)
- Test: `tests/lib/billing/overlap.test.ts`

**Interfaces:**
- Consumes: `currentAccessSubscription`, `getShopifyAccountPlan`, `PLAN_RANK`, `IN_LOCK_STRIPE_OPTIONS`, the operator-alert marker pattern in `sync.ts` / `notify.ts`.
- Produces:
  - `export async function settleBillingOverlap(db, accountId, deps: { stripe: Stripe; alert: (text: string) => Promise<void> }): Promise<"none" | "scheduled" | "kept">` — no Stripe access subscription, or no **live, non-test** Shopify charge (a remainder or a test charge never ends a Stripe plan) → `"none"`. Shopify tier ≥ Stripe tier and the subscription not already ending → `stripe.subscriptions.update(sub.id, { cancel_at_period_end: true }, IN_LOCK_STRIPE_OPTIONS)` under the advisory lock `billing-overlap:<accountId>`, then one operator alert (marker `hui_alert:shopify_overlap:<subscription id>`, claimed first; text: account id, both tiers, Stripe period end) → `"scheduled"`. Shopify tier lower → `"kept"` and the same once-only alert. Never cancels at once, never refunds, never touches the Shopify charge.
  - `export async function sweepBillingOverlaps(db, deps): Promise<{ scheduled: number; kept: number; failed: number }>`.

- [ ] **Step 1: Write failing tests:** `schedules the Stripe plan to end when the Shopify tier is the same or higher`; `keeps a higher Stripe plan and alerts once`; `does nothing without a Shopify charge`; `a test charge or a remainder does not end the Stripe plan`; `does nothing without a Stripe subscription`; `does not update a subscription that is already ending`; `a Stripe error is not swallowed by the single call and is counted by the sweep`; `the alert text has no email address and no token`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/billing/overlap.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement**; wire the sweep and the return-route call (try/catch, `err.name` and shop only; the redirect never depends on it).
- [ ] **Step 4: Run** `pnpm typecheck && pnpm test` (including `tests/trigger-config.test.ts`) — Expected: PASS.
- [ ] **Step 5: Commit** `feat(billing): an overlapping Stripe plan ends at period end once the plan is billed through Shopify`

### Task 12: Settings, link page and queue copy for the four plan states

**Files:**
- Modify: `src/components/site/settings-content.tsx`, `src/components/site/shopify-plan.tsx`, the connection card that renders the Shopify plan line, `src/components/site/shopify-link-content.tsx`, `src/lib/connectors/platform-copy.ts`, `src/lib/connectors/connections.ts`, `src/lib/billing/entitlement.ts` (`shopifyWriteBlockedMessage`), `src/lib/queue/apply.ts` and the article publish module (ledger ruling R2)
- Test: `tests/components/connection-card.test.tsx`, `tests/lib/connectors/` summary test, the link-page test, `tests/lib/queue/apply.test.ts`

**Interfaces:**
- Produces (`connections.ts`): the Shopify part of `ConnectionSummary` gains `plan: { state: "billing" | "covered" | "move_from_stripe" | "none"; tier: PlanId | null; interval: Interval | null; billingShopName: string | null; test: boolean }`. Every button goes to `/dashboard/billing/plan` (with `?move=1&plan=<tier>&interval=<interval>` for the move); there is no per-store URL.
  - `billing`: `"<Tier> plan, billed through Shopify"` + `Change plan`.
  - `covered`: `"Covered by your <Tier> plan, billed in <store>"`; no button.
  - `move_from_stripe`: `"Your <Tier> plan is billed by card. To apply fixes to this store, move your plan to Shopify. Your card plan then ends at the end of its period."` + `Move your plan to Shopify`.
  - `none`: `"Choose a plan"`.
- Produces (`platform-copy.ts`): `SHOPIFY_PLAN_NEEDED_MESSAGE` for `none`; `SHOPIFY_MOVE_PLAN_MESSAGE = "Your plan is billed by card. Move it to Shopify in Settings to apply this, then Refresh this item."`; `shopifyWriteBlockedMessage(db, siteId)` picks one.
- Produces (Settings): the billing store's Disconnect note: `"This store carries your HUI plan. Disconnecting it ends the plan for your other sites until you connect it again. To stop paying, cancel the plan on the Billing page. If you remove HUI from the store in Shopify, your plan stays until the end of the cycle you paid for."`
- Produces (link page): `no_plan` → "Last step: choose your HUI plan" + `Choose a plan` (picker); `move_from_stripe` → the move copy. A store linked to an account that already has a Shopify plan goes straight to Settings.

- [ ] **Step 1: Write failing tests:** one summary test per state; `a covered store shows which store bills the plan and no button`; `the billing store's disconnect note says what disconnecting and removing the app each do`; `a card-billed account sees Move your plan to Shopify linking to the picker with its tier preselected`; `a card-billed account's Shopify item fails with the move-plan copy and Shopify is never called`; `a second store on a paying account goes straight to Settings`; `the serialized card props contain neither shpat_ nor gid://`.
- [ ] **Step 2: Run** `pnpm vitest run tests/components tests/lib/connectors tests/lib/queue/apply.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm typecheck && pnpm lint && pnpm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(shopify): plan line and choose-plan step for account-level plans`

### Task 13: Cancel, uninstall and the paid remainder (model: most capable)

Spec D4: after a cancel in HUI or an uninstall of the billing store the account keeps its plan until the stored cycle end, then drops.

**Files:**
- Modify: `src/lib/billing/shopify-remainder.ts` (created in Task 7), `src/lib/connectors/shopify-installation.ts` (`markUninstalled`, where a link is created), `src/lib/connectors/shopify-webhooks.ts` (`app/uninstalled`, `shop/redact`), `src/lib/billing/shopify-account-plan.ts`, `src/lib/billing/entitlement.ts` (`billedBy.endsAt`, `billedBy.removed`), `src/lib/daily/prune.ts` (`shopifyDaily`), `src/app/billing/actions.ts` (`cancelShopifyPlan`, `cancelDuplicateCharge`), `src/components/billing/overview.tsx`, `src/lib/billing/plan-route.ts`
- Test: `tests/lib/billing/shopify-remainder.test.ts`, and extend `shopify-account-plan`, `entitlement`, `shopify-webhooks`, `shopify-installation`, `prune`, `billing-actions`, `billing-overview`, `apply` tests

**Interfaces:**
- Produces (`shopify-remainder.ts`):
  - From Task 7, unchanged: `REMAINDER_MAX_MS`, `remainderFromStored`, `grantRemainder` (keeps a better unexpired row), `clearRemaindersForAccount`. No API request is made for a remainder: after an uninstall there is nothing to ask (spec D4).
  - New here: `clearRemaindersForLink(tx, shopDomain, accountId): Promise<string[]>` (deletes every remainder for that shop; returns the other account ids for `enforceSiteLimit` after commit); `sweepEndedRemainders(db, now)` (rows with `endsAt <= now`: delete, then `enforceSiteLimit(accountId)`; this is also what lowers the tier at the end of a downgrade's cycle); `redactRemainders(tx, shopDomain)` (blanks shop domain and name). Decide here the ledger's carried item: after redact, rows with a null shop must not collide on the unique index (key the upsert on a non-null shop only; a redacted row is never upserted again).
- Produces (changed behaviour):
  - `markUninstalled`: after the existing guards (a delivery older than the installation, `onlyIf`) and before it clears the billing fields, inside its transaction: the account of the store's live link + `remainderFromStored(row)` → `grantRemainder`. Then as today (tokens wiped, billing fields cleared, connection disconnected).
  - `cancelShopifyPlan` (server action; session, ownership, the store is the account's billing store): reads the stored row; cancels an unapproved pending subscription first when one is stored and it is not the active charge (a failure stops the action with nothing written); `cancelShopifyCharge(shop, { prorate: false })` for the active charge (during a waiting downgrade that is the lower charge, which therefore never bills); then in one transaction `grantRemainder` from the stored row (which keeps the better row, so a paid-through Pro remainder is not replaced by the Starter charge's), set the installation to `"none"` and clear the pending id; `enforceSiteLimit` is not needed (the tier is unchanged). If the cancel call throws, nothing is written and the page shows fixed copy.
  - `cancelDuplicateCharge` (server action; the store is one of `others`): `cancelShopifyCharge(shop, { prorate: true })`, then `refreshShopifyBilling`; no remainder.
  - `markUninstalled` during a waiting downgrade: `grantRemainder` from the stored (lower) row keeps the better existing remainder; nothing else differs.
  - Remainders in `shopifyPayingStores`, `getShopifyAccountPlan` and `accountShopifyPaidSql`, and the "an upgrade clears the remainder" rule, were built in Task 7.
  - `Entitlement.billedBy` gains `endsAt: Date | null` and `removed: boolean`. A remainder is `source: "shopify"`; `shopifyWriteAllowed` is true for the account's other linked stores, and for the same store while it is still installed (cancel without uninstall).
  - `shop/redact` → `redactRemainders`. `shopifyDaily` → `sweepEndedRemainders`.
  - `planRoute`: an account on a remainder is on the Shopify route; `billingShop` is the remainder's store if still installed and linked, else null.
  - Billing page, remainder: rows Plan, `Paid through Shopify until <date>`, Sites; after a cancel: `You cancelled this plan. It runs until <date>.`; after an uninstall: `HUI was removed from <store name, or "your store">. Your plan ends on <date>.`; button `Choose a plan` (picker); no Cancel button, no Stripe controls.

- [ ] **Step 1: Write failing tests**
  - `shopify-remainder.test.ts`: `uninstall of a paying store with a future cycle end gives a remainder; no stored end, a past end, or a store that was not paying gives none`; `linking the store to another account deletes the first account's remainder and re-applies its site limit`; `the sweep deletes ended remainders and re-applies the site limit`; `when a downgrade's remainder ends the account drops to the active lower charge and its newest sites pause` (Pro remainder ended, Starter charge active, 3 sites → 2 newest paused, none deleted); `a remainder that has not ended is left alone`; `one failing account does not stop the sweep`; `redact blanks the store and keeps the tier and end date`; `two redacted remainders of one account do not collide`.
  - `entitlement.test.ts`: `after the billing store is uninstalled the account keeps Pro until the cycle end`; `one second after the cycle end the account has no plan` (and falls to Stripe when a subscription exists); `during a remainder writes to another linked store are allowed`.
  - `shopify-webhooks.test.ts`: `app/uninstalled for the billing store keeps the account's plan until the stored cycle end` (no site paused or deleted; tokens wiped; connection disconnected; no API request); `a duplicate delivery grants one remainder`; `a delivery older than the installation grants nothing`; `a bad signature grants nothing`; `an end date in the webhook body is ignored`; `shop/redact keeps the remainder but blanks its store`; `uninstalling a store that never paid leaves no remainder`; `a reinstalled store grants nothing until it is relinked`.
  - `billing-actions.test.ts`: `Cancel plan cancels the charge without proration and the account keeps its tier until the cycle end`; `a failed cancel changes nothing`; `Cancel during a waiting downgrade cancels the lower charge and the account keeps the higher tier to the old cycle end` (the Pro remainder is not replaced by a Starter one); `Cancel with an unapproved pending change cancels that subscription too`; `uninstall during a waiting downgrade keeps the higher tier to the old cycle end`; `only the owner of the billing store can cancel`; `cancelling a duplicate charge prorates and grants no remainder`; `a store that is not a duplicate cannot be cancelled through that action`.
  - `apply.test.ts`: `during a remainder an approved item for the uninstalled store is not applied and Shopify is never called`.
  - `shopify-installation.test.ts`: `disconnecting the billing store in Settings leaves no remainder and falls back to the other paying store, else Stripe, else none`.
  - `prune.test.ts`: `the daily Shopify job ends remainders`.
  - `billing-overview.test.tsx`: `a remainder left by a cancel or an uninstall shows the end date and offers Choose a plan, no Cancel and no Stripe controls`; `after shop/redact it says "your store"`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/billing tests/lib/connectors tests/lib/daily tests/lib/queue/apply.test.ts tests/app/billing-actions.test.ts tests/components/billing-overview.test.tsx` — Expected: FAIL.
- [ ] **Step 3: Implement.** The Shopify cancel request runs outside any transaction; the remainder insert and the status write commit together.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm lint && pnpm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(shopify): the account keeps its plan to the end of the paid cycle after a cancel or an uninstall`

### Task 14: Plan links lead to HUI's picker

**Files:**
- Create: `src/lib/billing/plan-destination.ts`
- Delete: `src/lib/billing/shopify-plan-url.ts` and its re-exports in `shopify-billing.ts` (no Shopify-hosted plan page exists with manual pricing)
- Modify: `src/components/billing/overview.tsx`, `src/components/dashboard/add-site-form.tsx` and `src/app/(app)/dashboard/actions.ts`, `src/components/report/report-view.tsx` and `audit-content.tsx`, `src/components/audit-progress.tsx` and its page, `src/components/site/locked-tab.tsx` / `gated-tab.tsx`, `src/components/site/settings-content.tsx`, `src/components/dashboard/dashboard-content.tsx`
- Test: `tests/lib/billing/plan-destination.test.ts`, `tests/lib/billing/no-direct-pricing-links.test.ts`, component tests (extend)

**Interfaces:**
- Consumes: `planRoute`, `storeFromPass` (`src/lib/connectors/shopify-link.ts`), `SHOPIFY_LINK_PATH`.
- Produces:
  - `export type PlanDestination = { route: "stripe"; href: "/pricing" } | { route: "shopify"; href: "/dashboard/billing/plan" | typeof SHOPIFY_LINK_PATH }`
  - `export async function planDestination(db: Db, accountId: string, opts?: { passShop?: string | null }): Promise<PlanDestination>` — `planRoute` Shopify → the picker; else `opts.passShop` is an installed, unlinked store → the link page; else Stripe. Always an internal path; no query string.
  - `export const PLAN_LINK_LABEL = { choose: "Choose a plan", see: "See plans", upgrade: "Upgrade to add more" } as const` (one set: the picker is HUI's for both routes).
- Each surface takes the destination as a prop from its server parent and renders `href`. Signed-out viewers (public report, skipped free audit) keep `/pricing` as the default prop.

- [ ] **Step 1: Write failing tests**
  - `plan-destination.test.ts`: `an account with no store goes to /pricing`; `an account billed through Shopify, on a remainder, or with a linked store and no Stripe plan goes to the picker`; `a Stripe subscriber with a linked store stays on the Stripe route`; `a store pass alone goes to the link page`; `a pass for an unknown or uninstalled store is ignored`.
  - Component tests, one per surface (billing page, add-site form `no_plan` and `site_limit`, unpaid report, skipped audit, locked tab, unpaid Settings, dashboard "Reactivate"): `a Shopify-route account's link goes to the picker`; `the public report still links to /pricing`.
  - `no-direct-pricing-links.test.ts`: `no signed-in component links to /pricing directly` — reads every file under `src/components/{billing,dashboard,report,site,account,app}`, `src/components/audit-progress.tsx` and `src/app/(app)`; fails on a literal `"/pricing"` outside `plan-destination.ts`, with a printed allow-list (the signed-out default props); `no file links to admin.shopify.com/.../pricing_plans`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/billing tests/components` — Expected: FAIL.
- [ ] **Step 3: Implement.** `grep -rn "shopifyPlanPageUrl\|planSelectionUrl\|pricing_plans" src` → no hits.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm lint && pnpm test` — Expected: PASS.
- [ ] **Step 5: Commit** `fix(shopify): plan links lead a Shopify merchant to HUI's plan picker, never to card checkout`

### Task 15: Release (controller + Edmond)

**Files:**
- Modify: `docs/superpowers/specs/2026-12-15-shopify-connector-design.md` (the edits in the addendum §6), `docs/shopify/app-store-listing.md` (clear the remaining [confirm] marks on pricing), `.env.example` only if a variable changed (`SHOPIFY_APP_HANDLE` is no longer used for a plan page; keep it if `shopifyPartner()` still reads it)

- [ ] **Step 1:** `pnpm typecheck && pnpm lint && pnpm test && pnpm build` — all green.
- [ ] **Step 2: Whole-change review** against the Review Focus list; `grep -rn "Shopify App Pricing\|plan page\|welcome link\|plan_handle\|billed by Shopify: it is outside\|pays for its own site" src` → no stale comment or copy.
- [ ] **Step 3: Migration** `pnpm db:migrate` against production **before** any push (four additive columns and one new table; safe under the running code).
- [ ] **Step 4: Deploy** worker (Trigger.dev), then web (push GitHub main only when Edmond says so). Order: migration → worker → web.
- [ ] **Step 5 (Edmond):** confirm the pricing method is still "Manual pricing (legacy)"; type the listing's pricing text from the addendum §7 table.
- [ ] **Step 6 (controller + Edmond), development store:** choose Pro annual in HUI → Shopify's approval page shows $1,290 (test) → approve → billing page says "Pro, billed through Shopify in <store>", 5 sites, test charge; decline a second attempt → nothing changes; add a plain site → its first audit runs; apply one fix to the store; change to Agency → all sites resume; change to Starter monthly → Shopify's approval page says it replaces the subscription once the cycle is complete; the billing page still says Pro with "Changes to Starter on <date>" and all sites keep running; change back to Pro → the note is gone; (the drop at the cycle end is covered by tests: do not wait 30 days); link a second store → "Covered by…", and a hand-posted `choosePlan` for it is refused; signed in as a merchant with no plan, click every plan link (Billing, Add a site, an unpaid report, a skipped audit, a locked tab, Settings): each opens HUI's picker, none opens `/pricing` or Stripe; Cancel plan → "runs until <date>", Shopify shows the charge cancelled; choose a plan again; uninstall the billing store → "HUI was removed… ends on <date>", other sites keep running, nothing can be applied to the removed store; reinstall and relink → the picker is offered again (1.2.2). Compare every amount on Shopify's approval page with `https://huiformula.com/pricing`. Record the results in the ledger.
- [ ] **Step 7: Commit** `docs(shopify): connector spec follows the account-level plan and Billing API decisions`

## Not in this plan

- Shopify App Pricing (managed pricing), plan handles, private plans, a Shopify-hosted plan page.
- A plan above 10 sites through Shopify, and Shopify usage charges.
- Free trials (spec D11) and discounts on Shopify charges, including the Founding Agency discount.
- A remainder when a charge ends without a cancel in HUI, an uninstall or a downgrade (frozen store, charge cancelled from Shopify's side).
- Any use of the Partner API; a store whose token is broken keeps its stored plan until the token works again.
- Moving the charge from one store to another in one step (cancel, then choose a plan and pick the other store).
- Automatic refunds (Edmond refunds by hand: Stripe, or the Partner Dashboard for Shopify charges, and deletes the remainder record if one exists).
- Moving a plan from Shopify back to Stripe in one click.
- A comp flag for accounts outside the beta list (spec D9).
