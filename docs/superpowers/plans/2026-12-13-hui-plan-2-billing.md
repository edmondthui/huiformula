# HUI Plan 2 — Billing (Stripe plans, Agency per-site pricing, entitlements) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A signed-in owner picks Starter, Pro or Agency (monthly or annual) on `/pricing`, pays in Stripe Checkout, manages billing in the Customer Portal, and HUI grants access and enforces site limits from the mirrored subscription. Agency is billed for extra sites above 10, and the quantity follows the site count.

**Architecture:** Plan constants live in one module (`src/lib/billing/plans.ts`). Stripe Products/Prices are created by an idempotent setup script and found at runtime by `lookup_key`. Stripe is the source of truth. A signed webhook route re-fetches the subscription on every lifecycle event and upserts a local mirror (`subscriptions`). Each event id is recorded once, so ordering and duplicates are harmless. A single `getAccountEntitlement` replaces every beta check. Beta emails keep access as a comp.

**Tech Stack:** Next.js 16.5 App Router (route handler + server actions), Drizzle + Postgres (PGlite in tests), `stripe` Node SDK v23 on API version `2026-09-30.endive`, vitest, pnpm, Stripe CLI for local webhooks.

**Spec:** `docs/strategy/2026-12-13-pricing-and-gtm.md` (§3 plans, §5 retention items in scope, §8 product changes), extending `docs/superpowers/specs/2026-12-11-mvp-design.md` §1 (billing). Read both. **Out of scope** (later plans): the $9 pause plan and in-app cancellation flow, white-label/client workspaces/seats, Pro extra sites, managed-AI add-on, lifecycle emails beyond payment-failed.

## Global Constraints

- Read `node_modules/next/dist/docs/` before writing route handlers, server actions and pages (AGENTS.md). Session and DB reads inside `<Suspense>`; no `"use cache"` on user data.
- Plans (exact, USD cents): `starter` monthly 4900 / annual 49000, 1 site, 8 articles/site; `pro` 12900 / 129000, 5 sites, 20; `agency` 27900 / 279000, 10 included sites, unlimited, 30; Agency extra site 1900 monthly / 19000 annual.
- Stripe lookup keys (exact): `hui_starter_monthly`, `hui_starter_annual`, `hui_pro_monthly`, `hui_pro_annual`, `hui_agency_monthly`, `hui_agency_annual`, `hui_agency_extra_site_monthly`, `hui_agency_extra_site_annual`. One Product per plan (Starter, Pro, Agency) plus one Product "Agency extra site"; monthly/annual are Prices on the same Product.
- Founding coupon id `founding-agency`: `percent_off: 30`, `duration: "forever"`, `max_redemptions: 50`, `applies_to` the Agency and Agency-extra-site products. Auto-applied only to **Agency annual** checkouts while `coupon.valid`.
- Stripe rules: one `StripeClient` instance (no global key); never pass `payment_method_types`; pass `integration_identifier: "hui-checkout-" + 8 random lowercase letters`; webhooks are required, not optional; verify every webhook signature against the raw body; resolve events through the Stripe object graph (subscription → customer → `billing_customers`), metadata `accountId` only as a fallback.
- `automatic_tax` stays **off** until Edmond has an active Stripe Tax registration (see Task 8 note). Do not enable it in code.
- Keys from env only: `STRIPE_SECRET_KEY` (a restricted key, `rk_`), `STRIPE_WEBHOOK_SECRET`. Never logged; log `err.name` only. Never in client props.
- Access-granting statuses: `active`, `trialing`, `past_due` (Stripe is retrying). Every other status (`canceled`, `unpaid`, `incomplete`, `incomplete_expired`, `paused`) = no paid access. Data is never deleted on loss of access.
- Beta emails (`HUI_BETA_EMAILS`, verified) keep access with `source: "beta"`, Agency features, and a 10-site limit (`BETA_MAX_SITES`), with no Stripe subscription.
- Over-limit sites are **paused, not deleted** (`sites.paused_at`); the newest sites pause first; paused sites get no daily runs and show "Paused: over your plan's site limit".
- Copy: prices shown as `$49/mo`, annual as `$490/yr (2 months free)`; guarantee line exactly `14-day money-back guarantee. Email hello@huiformula.com.`
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Deploy order: migration → worker → web; webhook endpoint registered in Stripe before the pricing page goes live.

## Review Focus

1. Webhooks arrive out of order or twice (`customer.subscription.updated` before `checkout.session.completed`, or a replay) → mirror ends equal to Stripe's current subscription; a duplicate event id is a no-op 200. (Task 4 test)
2. Owner returns from Checkout before the webhook lands → `/billing/success` says "Confirming your payment…" and refreshes; it never says "no plan" and never grants access from the URL. (Task 5 test)
3. Two "Add site" submits race on Agency at 10 sites → exactly one 11th site, and the Stripe extra-site quantity equals `active sites − 10`. (Task 6 test)
4. Agency with 18 sites downgrades to Pro → 13 newest sites paused, none deleted; upgrading back unpauses them. (Task 6 test) The Customer Portal cannot change a multi-product subscription, and Agency with extra sites has two products, so that owner emails support (the billing page says so) and the downgrade is made in the Stripe Dashboard; the webhook mirrors it and the pause logic applies exactly as for any other subscription change.
5. Card fails at renewal (`past_due`) → access continues and the owner gets one email; Stripe gives up (`unpaid`/`canceled`) → daily runs stop, data kept, dashboard shows a "Reactivate" link. (Task 4 + Task 7 tests)

---

### Task 1: Plans module, Stripe client, catalog setup script

**Files:**
- Create: `src/lib/billing/plans.ts`, `src/lib/billing/stripe.ts`, `scripts/stripe-setup.ts`
- Modify: `package.json` (add `stripe@^23`, script `"stripe:setup": "tsx scripts/stripe-setup.ts"`), `.env.example` (`STRIPE_SECRET_KEY=`, `STRIPE_WEBHOOK_SECRET=` with comment `# restricted key (rk_), from a Stripe sandbox for dev`)
- Test: `tests/lib/billing/plans.test.ts`

**Interfaces:**
- Produces (`plans.ts`): `type PlanId = "starter" | "pro" | "agency"`; `type Interval = "month" | "year"`; `PLANS: Record<PlanId, { name: string; monthlyCents: number; annualCents: number; includedSites: number; unlimitedSites: boolean; articlesPerSite: number }>`; `EXTRA_SITE_CENTS: { month: 1900; year: 19000 }`; `lookupKey(plan: PlanId | "agency_extra_site", interval: Interval): string`; `planFromLookupKey(key: string): { plan: PlanId | "agency_extra_site"; interval: Interval } | null`; `siteLimit(plan: PlanId): number | null` (null = unlimited); `extraSitesFor(plan: PlanId, activeSites: number): number` (= `max(0, activeSites − 10)` for agency, else 0).
- Produces (`stripe.ts`): `getStripe(): Stripe` — lazy singleton `new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: "2026-09-30.endive" })`, throws `Error("Billing is not configured")` when the key is missing; `getPriceIdsByLookupKey(keys: string[]): Promise<Record<string, string>>` (one `prices.list({ lookup_keys, active: true })`, cached in module memory for 10 minutes).

- [ ] **Step 1: Write failing tests:** `lookupKey("agency_extra_site","year") === "hui_agency_extra_site_annual"`; `planFromLookupKey("hui_pro_monthly")` → `{plan:"pro",interval:"month"}`, unknown key → `null`; `siteLimit("starter")===1`, `siteLimit("agency")===null`; `extraSitesFor("agency",9)===0`, `("agency",25)===15`, `("pro",7)===0`; `PLANS.agency.annualCents === 279000`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/billing/plans.test.ts` — FAIL.
- [ ] **Step 3: Implement** both modules. Write `scripts/stripe-setup.ts`: for each Product (`Starter`, `Pro`, `Agency`, `Agency extra site`), find by `metadata.hui_product` or create; for each lookup key, create the Price only if no active price has that key (`transfer_lookup_key: false`), `recurring.interval` from the key, `tax_behavior: "exclusive"`; create coupon `founding-agency` if missing. Prints a table of lookup key → price id. Safe to re-run.
- [ ] **Step 4: Run** the test, `pnpm typecheck`; run `pnpm stripe:setup` twice against the dev sandbox — second run creates nothing. Commit.

### Task 2: Billing schema and site pausing column

**Files:**
- Modify: `src/lib/db/schema.ts`
- Create: migration via `pnpm db:generate --name billing` (additive only)
- Test: `tests/lib/db/billing-schema.test.ts`

**Interfaces:**
- Produces:
  - `billingCustomers` (`billing_customers`): `accountId` text PK, `stripeCustomerId` text unique not null, `createdAt`.
  - `subscriptions`: `id` text PK (Stripe `sub_…`), `accountId` text not null (index), `status` text, `plan` text (`PlanId`), `interval` text (`Interval`), `extraSites` integer default 0, `currentPeriodEnd` timestamptz null, `cancelAtPeriodEnd` boolean default false, `paymentFailedNotifiedAt` timestamptz null, `updatedAt`.
  - `stripeEvents` (`stripe_events`): `id` text PK (`evt_…`), `type` text, `receivedAt`.
  - `sites.pausedAt` timestamptz null.

- [ ] **Step 1: Write failing test** on `createTestDb()`: inserting a second `billing_customers` row with the same `stripe_customer_id` throws; inserting the same `stripe_events.id` twice throws; a new site has `paused_at = null`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/db/billing-schema.test.ts` — FAIL.
- [ ] **Step 3: Implement** schema + generate migration.
- [ ] **Step 4: Run** test + `pnpm typecheck` — PASS. Commit.

### Task 3: Entitlement — one function replaces the beta checks

**Files:**
- Create: `src/lib/billing/entitlement.ts`
- Modify: `src/lib/daily/entitlement.ts` (`isSiteEntitled` uses the new function and `sites.pausedAt`), `src/lib/daily/dispatch.ts` (if it calls `isAccountBeta` directly)
- Test: `tests/lib/billing/entitlement.test.ts`, extend `tests/lib/daily/` entitlement test

**Interfaces:**
- Consumes: `PLANS`, `siteLimit` (Task 1); tables (Task 2); `isBetaUser` (`src/lib/beta.ts`).
- Produces: `type Entitlement = { source: "subscription" | "beta" | "none"; plan: PlanId | null; status: string | null; siteLimit: number | null; articlesPerSite: number; canManageBilling: boolean }`; `getAccountEntitlement(db: Db, user: { id: string; email: string; emailVerified: boolean }): Promise<Entitlement>`; `getAccountEntitlementById(db: Db, accountId: string): Promise<Entitlement>` (loads the user row); `hasPaidAccess(e: Entitlement): boolean` (= `source !== "none"`); `ACCESS_STATUSES = ["active","trialing","past_due"] as const`.
- Rules: a subscription with an access status wins over beta (so a beta user who subscribes sees their real plan). Several subscription rows → the access-status one with the latest `updatedAt`. Beta → `{source:"beta", plan:"agency", siteLimit: BETA_MAX_SITES, articlesPerSite: 30, canManageBilling:false}`. Unverified email → `none`. `none` → `siteLimit: 0, articlesPerSite: 0`.

- [ ] **Step 1: Write failing tests:** no sub + non-beta → `none`; `past_due` pro → `subscription`, `siteLimit 5`; `canceled` starter + beta email → `beta`; `active` agency → `siteLimit null`; unverified beta email → `none`; `isSiteEntitled` false for a paused site even when daily is on and the owner has access; true for an active Starter owner's unpaused site with daily on.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Update the doc comment in `daily/entitlement.ts` (drop "Plan 2 swaps in…").
- [ ] **Step 4: Run** the billing + daily test folders — PASS. Commit.

### Task 4: Webhook route and subscription mirror

**Files:**
- Create: `src/app/api/stripe/webhook/route.ts`, `src/lib/billing/sync.ts`, `src/lib/billing/notify.ts`
- Test: `tests/lib/billing/sync.test.ts`, `tests/app/api/stripe-webhook.test.ts`, fixtures `tests/fixtures/stripe/*.json` (subscription objects built by hand, minimal fields)

**Interfaces:**
- Consumes: `planFromLookupKey`, `getStripe`, tables, `enforceSiteLimit` (Task 6 — call it here; until Task 6 lands, a no-op export from `src/lib/billing/site-limit.ts` is created in this task with the final signature).
- Produces (`sync.ts`): `mirrorFromSubscription(sub: Stripe.Subscription): { id; status; plan; interval; extraSites; currentPeriodEnd: Date | null; cancelAtPeriodEnd }` — plan/interval from the base item's `price.lookup_key`, `extraSites` = quantity of the `agency_extra_site` item (0 if none), `currentPeriodEnd` from `items.data[0].current_period_end` (it lives on items in current API versions); throws `UnknownPriceError` if no item maps to a plan. `applySubscription(db: Db, sub: Stripe.Subscription): Promise<{ accountId: string } | null>` — resolves account via `billing_customers.stripe_customer_id = sub.customer`, falling back to `sub.metadata.accountId` (and then inserts the `billing_customers` row); upserts the mirror; calls `enforceSiteLimit(db, accountId)`; returns null (and logs) when no account resolves. `handleStripeEvent(db: Db, event: Stripe.Event, deps: { retrieveSubscription(id: string): Promise<Stripe.Subscription>; sendEmail: typeof sendEmail; now: Date }): Promise<void>`.
- Event handling (exact list; configure only these in the Stripe endpoint): `checkout.session.completed` (link customer → account from `client_reference_id`, then apply its subscription); `customer.subscription.created|updated|deleted|paused|resumed` (**re-fetch** the subscription by id, then apply — never trust the payload's ordering); `invoice.paid` (re-fetch + apply; clear `paymentFailedNotifiedAt`); `invoice.payment_failed` (re-fetch + apply; email the owner once per failure streak using `paymentFailedNotifiedAt`: subject `Your HUI payment didn't go through`, body links the Portal via `/dashboard/billing`); `charge.dispute.created`, `charge.refunded`, `radar.early_fraud_warning.created` (email `EMAIL_REPLY_TO` / hello@ with the charge id and resolved account; no automatic access change).
- Route: `POST` reads `await req.text()`, verifies with `getStripe().webhooks.constructEvent(body, sig, STRIPE_WEBHOOK_SECRET)` → 400 on failure. Insert `stripe_events` first inside a transaction with the handling; unique-violation → return 200 without handling. Handler error → 500 (Stripe retries) and the event row rolls back.

- [ ] **Step 1: Write failing tests** (`sync.test.ts`, PGlite, fake `retrieveSubscription`): Agency annual sub with extra-site qty 3 → mirror `{plan:"agency", interval:"year", extraSites:3}`; `updated` event whose payload says `active` but re-fetch says `canceled` → mirror `canceled`; same event id twice → second call is a no-op (one `stripe_events` row, mirror unchanged); customer unknown but `metadata.accountId` set → `billing_customers` row created; `invoice.payment_failed` twice in one streak → one email; then `invoice.paid` then another failure → second email.
- [ ] **Step 2: Write failing route test:** bad signature → 400; valid signature (sign with `stripe.webhooks.generateTestHeaderString`) → 200 and handler called once.
- [ ] **Step 3: Run** — FAIL.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run** tests + `pnpm typecheck` — PASS. Locally: `stripe listen --forward-to localhost:3000/api/stripe/webhook`, `stripe trigger customer.subscription.updated` → 200 in logs. Commit.

### Task 5: Checkout, Customer Portal, success page

**Files:**
- Create: `src/lib/billing/checkout.ts`, `src/app/billing/actions.ts`, `src/app/billing/success/page.tsx`, `src/app/dashboard/billing/page.tsx`
- Test: `tests/lib/billing/checkout.test.ts`, `tests/app/billing-success.test.tsx`

**Interfaces:**
- Consumes: `getStripe`, `getPriceIdsByLookupKey`, `lookupKey`, `extraSitesFor`, `getAccountEntitlement`.
- Produces (`checkout.ts`): `getOrCreateCustomer(db, stripe, user): Promise<string>` (row in `billing_customers`, `metadata.accountId`, under `pg_advisory_xact_lock(hashtext('billing-customer:'+id))`); `buildCheckoutParams(args: { customerId: string; accountId: string; plan: PlanId; interval: Interval; activeSites: number; priceIds: Record<string,string>; foundingValid: boolean; baseUrl: string; identifier: string }): Stripe.Checkout.SessionCreateParams` — pure. `mode:"subscription"`, `client_reference_id: accountId`, `subscription_data.metadata.accountId`, line items: base price qty 1, plus for agency the extra-site price with qty `extraSitesFor("agency", activeSites)` when > 0; `discounts:[{coupon:"founding-agency"}]` only when `plan==="agency" && interval==="year" && foundingValid`, otherwise `allow_promotion_codes: true`; `success_url: ${baseUrl}/billing/success?session_id={CHECKOUT_SESSION_ID}`, `cancel_url: ${baseUrl}/pricing`; `integration_identifier: identifier`; no `payment_method_types`, no `automatic_tax`.
- Produces (`actions.ts`): `startCheckout(formData)` (fields `plan`, `interval`; signed-out → `/sign-in?next=/pricing`; unverified → `/pricing?billing=verify`; already has an access-status subscription → open the Portal instead of a second subscription); `openBillingPortal()` (`billingPortal.sessions.create({ customer, return_url: ${baseUrl}/dashboard/billing })`).
- Success page: owner-checked; if the mirror has an access-status subscription → "You're on {Plan}." + link to dashboard; otherwise "Confirming your payment…" with a client refresh every 3 s for up to 60 s, then "This is taking longer than usual. Your payment is safe; refresh in a minute or email hello@huiformula.com."
- `/dashboard/billing`: plan, interval, status (past_due → "Payment failed — update your card"), renewal date, site usage `N of L sites` (`N sites (10 included + X extra)` on Agency), "Manage billing" (Portal) button, or plan picker link when `none`; beta → "You're in the HUI beta. No billing needed."
- Portal configuration (Stripe dashboard, documented in `docs/runbook-deploy.md`): allow cancel (at period end), payment method update, invoice history, and plan switching between the six base prices; proration `create_prorations`.

- [ ] **Step 1: Write failing tests** for `buildCheckoutParams`: starter monthly → one line item, `allow_promotion_codes: true`, no `discounts`; agency annual with 14 active sites + founding valid → two items (extra qty 4), `discounts` set, no `allow_promotion_codes`; agency annual founding invalid → no discounts; `payment_method_types` and `automatic_tax` absent; `client_reference_id === accountId`.
- [ ] **Step 2: Write failing render test** for the success page: no mirror row → "Confirming your payment…"; active row → "You're on Pro."
- [ ] **Step 3: Run** — FAIL.
- [ ] **Step 4: Implement.** `identifier` is generated per call (8 random lowercase letters).
- [ ] **Step 5: Run** tests + typecheck — PASS. Manual: test card `4242 4242 4242 4242` buys Pro monthly in the sandbox; mirror shows `active`; Portal opens. Commit.

### Task 6: Site limits, Agency quantity sync, pausing

**Files:**
- Create/complete: `src/lib/billing/site-limit.ts`
- Modify: `src/lib/dashboard/add-site.ts` (rename `addBetaSite` → `addSite`, keep the transaction/advisory lock), `src/app/dashboard/actions.ts`, `src/components/dashboard/add-site-form.tsx` (confirmation for a paid extra site), `src/lib/dashboard/sites.ts` / `src/components/dashboard/site-card.tsx` (paused badge)
- Test: `tests/lib/billing/site-limit.test.ts`, update `tests/lib/dashboard/add-site*.test.ts`

> Note: `add-site-form.tsx`, `site-card.tsx`, `dashboard-content.tsx` and `dashboard/page.tsx` have uncommitted edits in the working tree at plan time. Commit or stash them before this task, and keep their changes.

**Interfaces:**
- Consumes: `getAccountEntitlement`, `extraSitesFor`, `getStripe`, `getPriceIdsByLookupKey`.
- Produces: `enforceSiteLimit(db: Db, accountId: string): Promise<{ paused: string[]; resumed: string[] }>` — with limit L (null = unlimited, 0 for `none` → **no pausing on `none`**, since daily runs are already off and pausing would scramble the order on re-subscribe): sites ordered by `createdAt` asc; the first L unpaused/paused become unpaused, the rest paused. `syncAgencyExtraSites(db: Db, accountId: string, deps: { stripe: Stripe }): Promise<void>` — when the access subscription is agency, set the extra-site item quantity to `extraSitesFor("agency", count of unpaused sites)` with `proration_behavior: "create_prorations"` (add the item if missing, delete it when the quantity becomes 0); no-op otherwise.
- `addSite` decision gains reasons `"no_plan"` (replaces `not_beta` for signed-in users without access) and `"confirm_extra_site"` (Agency at ≥10 active sites and the form did not send `confirmExtraSite=1`). Starter/Pro at their limit → `site_limit` (copy: "Your plan includes N sites. Upgrade to add more." with a link to `/dashboard/billing`). After a committed insert on Agency over 10 → `syncAgencyExtraSites`; if Stripe fails, the site stays and the error is logged; the next webhook or a nightly `syncAgencyExtraSites` sweep (add to the existing daily dispatch task) repairs it.
- The first audit for a new site still runs on HUI's key in mode `beta` exactly as today (BYOK audits arrive with Plan 5).

- [ ] **Step 1: Write failing tests:** Pro owner with 5 sites adds a 6th → `site_limit`; Agency owner with 10 sites, no confirm → `confirm_extra_site`, no row; with confirm → site created and fake stripe `subscriptionItems.update` called with quantity 1; two concurrent confirmed adds at 10 → 12 sites and final quantity 2; downgrade agency→pro with 18 sites → `enforceSiteLimit` pauses the 13 newest; upgrade back → `resumed` has 13; `none` → nothing paused.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Copy for the confirm step: `Adding this site costs $19/mo ($190/yr on annual), prorated. Add it?`
- [ ] **Step 4: Run** dashboard + billing tests + typecheck — PASS. Commit.

### Task 7: Swap the beta gates for paid access

**Files:**
- Modify: `src/components/site/gated-tab.tsx`, `src/components/site/locked-tab.tsx`, `src/app/sites/[siteId]/loop/actions.ts`, `src/components/dashboard/dashboard-content.tsx`, `src/components/site/overview-content.tsx`, `src/components/site/settings-content.tsx`, `src/lib/dashboard/sites.ts` / view builders that take a `beta` boolean (rename the parameter to `paid`)
- Test: update existing tests under `tests/components` / `tests/lib/dashboard` that assert beta gating

**Interfaces:**
- Consumes: `getAccountEntitlement`, `hasPaidAccess`.
- Every `isBetaUser(user.email)` call outside `src/lib/beta.ts` and `src/lib/billing/entitlement.ts` is replaced by `hasPaidAccess(await getAccountEntitlement(db, user))`. Locked copy becomes: `This is part of a paid plan.` + link `See plans` → `/pricing`; when the account has a non-access subscription (`unpaid`/`canceled`): `Your plan is inactive. Your data is kept.` + `Reactivate` → `/dashboard/billing`.

- [ ] **Step 1: Update/write failing tests:** non-beta owner with an `active` Starter sub sees the Loop tab content; owner with a `canceled` sub sees `Your plan is inactive. Your data is kept.`; owner with nothing sees `See plans`; beta owner unchanged.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** `rg "isBetaUser|isAccountBeta" src` afterwards lists only `src/lib/beta.ts` and `src/lib/billing/entitlement.ts`.
- [ ] **Step 4: Run** `pnpm test` + typecheck + lint — PASS. Commit.

### Task 8: Pricing page, FAQ, terms, runbook

**Files:**
- Modify: `src/app/pricing/page.tsx`, `src/components/home/faq.tsx`, `src/app/terms/page.tsx`, `docs/runbook-deploy.md`
- Create: `src/components/pricing/plan-grid.tsx` (client component for the monthly/annual toggle)
- Test: `tests/app/pricing.test.tsx`

**Interfaces:**
- Consumes: `PLANS`, `EXTRA_SITE_CENTS`, `startCheckout`.
- Page: header eyebrow `Pricing`, title `One price per site count. Your AI key, your AI bill.`; toggle **defaults to Annual**; four cards (Starter, Pro, Agency marked "Best value for agencies", Done-for-you with `Book a call` → `mailto:hello@huiformula.com?subject=Done-for-you`); every card lists sites, articles/site/month, "Daily checks, review queue, one-click WordPress fixes, Search Console"; Agency card adds `+$19/site/mo after 10 sites` and, on Annual, `Founding Agency: 30% off for life (first 50)`. Free audit line above the grid linking `/start`. Guarantee line (Global Constraints) under the grid. Buttons are `<form action={startCheckout}>` with hidden `plan`/`interval`. Keep `CaseStudyProof`. Remove the waitlist form from this page (the `waitlist` table and API stay).
- FAQ: replace the "Paid plans will be…" answer with the live prices and the BYOK note: `You pay your AI provider directly for what HUI uses on your key; HUI shows estimated usage per run.`
- Terms "Paid plans": billing monthly or annually in advance via Stripe; cancel anytime in the billing portal, access to the end of the paid period; 14-day money-back guarantee on the first payment; prices may change with 30 days' notice; customer pays their own AI provider.
- Runbook: create restricted key (permissions: Customers write, Checkout Sessions write, Subscriptions write, Prices read, Products read, Coupons read, Billing Portal write, Webhook endpoints read); `pnpm stripe:setup` in live mode; register the endpoint with exactly the Task 4 events; Portal configuration; **Stripe Tax: register in Edmond's tax jurisdictions first, then a follow-up change turns on `automatic_tax` + `customer_update.address: "auto"`** — until then no tax is collected.

- [ ] **Step 1: Write failing render test:** Annual selected by default and Pro shows `$1,290/yr`; switching to Monthly shows `$129/mo`; Agency card contains `+$19/site/mo after 10 sites`; guarantee line present; no waitlist form.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** (read the `craft` / existing page styles; reuse `PageHeader`, `card-hairline glass`).
- [ ] **Step 4: Run** `pnpm test`, typecheck, lint, `pnpm build` — PASS. Manual end-to-end in the sandbox: buy Agency annual with 12 sites → coupon applied, extra qty 2; downgrade to Pro in Portal → 7 sites paused; cancel → access to period end, then locked copy. Commit.
