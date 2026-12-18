# HUI — Shopify plans are HUI account plans — Design addendum

Status: **revised 2026-12-16 (second revision)** after Edmond's decision that billing has one source of truth, HUI's own plans, pushed to Shopify as charges (D12). D1–D11 were confirmed by Edmond earlier the same day; D1, D3, D4, D5, D7, D9, D10 and §8 are changed by D12 as marked. **Edmond confirmed the revised decisions on 2026-12-16:** he switches the app to manual pricing himself; Cancel keeps the plan to the end of the paid cycle; **every downgrade takes effect at the end of the current cycle**; development stores get test charges and his live stores stay on the beta list; a duplicate charge is cancelled with a prorated credit; the charge names; the listing's pricing text is the one hand-typed copy. **Third revision, same day, after live checks on the development store** (ledger, "Before executing 2" and Ruling R4): a deferred downgrade is reported active by Shopify at once, so HUI itself keeps the higher tier to the end of the paid cycle (D4); the Partner API does not see Billing API charges, so it is no longer used (D12). Addendum to `2026-12-15-shopify-connector-design.md` (the "connector spec"). Where the two disagree about billing, this document wins. Implementation plan: `docs/superpowers/plans/2026-12-16-hui-plan-11b-shopify-plan-sync.md` (Tasks 1–4 were built before this revision; Task 5 adjusts them).

## 1. Goal

Edmond's decisions of 2026-12-16 (binding):

- The same three plans at the same prices for every customer: **Starter $49/mo (1 site), Pro $129/mo (5 sites), Agency $279/mo (10 sites)**; annual is 2 months free ($490, $1,290, $2,790 a year).
- A plan paid through a store is the **HUI account's plan**: its site count covers that store and the account's other sites of any kind, with the same limits as the same tier paid by card.
- **One plan per account.** Shopify or Stripe only collects the money.
- **Agency through Shopify stops at 10 sites.** No Shopify usage charges.
- **One source of truth for billing: HUI (D12).** Plans, prices and limits live only in `PLANS` (`src/lib/billing/plans.ts`, what huiformula.com/pricing shows). For an account on the Shopify route HUI creates the Shopify charge itself through the Billing API. Nothing about plans is configured in the Partner Dashboard.

What is deployed today: a store's Shopify plan pays for that one site at Starter limits, read from the Partner API. Built but not deployed (plan 11b Tasks 1–4, HEAD `dc3d357`): the account-level plan derived from paying stores. No Shopify plan or charge exists anywhere, and migration 0023 has not been applied to production, so nothing has to be migrated.

## 2. Decisions

### D12. HUI defines the plans and creates the Shopify charge (new; replaces Shopify App Pricing)

**Decided by Edmond, who sets the pricing method to "Manual pricing (legacy)" himself before any plan exists.** The app's pricing method is **manual pricing (Billing API)**, not Shopify App Pricing. App Store requirement 1.2.1 allows either: "Your app must use Shopify App Pricing or the Shopify Billing API for any app charges."

- **Creating a charge.** The owner picks a plan and interval in HUI's own picker (D10). HUI calls Admin GraphQL `appSubscriptionCreate` with the store's token: `name` and one `lineItems[].plan.appRecurringPricingDetails { price { amount, currencyCode: USD }, interval: EVERY_30_DAYS | ANNUAL }` built by one function from `PLANS`; `returnUrl` = `https://huiformula.com/api/shopify/billing/return?shop=<shop>`; `replacementBehavior` `STANDARD` for a first charge or an upgrade and `APPLY_ON_NEXT_BILLING_CYCLE` for a downgrade (D4); no `trialDays` (D11); `test` per D9. HUI redirects the owner to the returned `confirmationUrl`, where the merchant approves or declines on Shopify's page.
- **Charge names:** `HUI Starter`, `HUI Pro`, `HUI Agency`, with ` (annual)` appended for yearly. The name is what the merchant sees on the Shopify invoice.
- **Reading the state.** The return link and every later check ask the Admin API with the store's token: `currentAppInstallation { activeSubscriptions { id name status test currentPeriodEnd lineItems { plan { pricingDetails { ... on AppRecurringPricing { interval price { amount currencyCode } } } } } } }` plus `shop { plan { partnerDevelopment } }`. Only `status: ACTIVE` counts. Nothing is granted from a URL parameter or a webhook body. An Admin API failure keeps the stored answer.
- **Tier of a charge:** from its name (the names above), else from its price and interval matched against `PLANS`, else **Starter** with one log line (shop only), so a paying store is never locked out. A later price change in `PLANS` applies to new charges only; an existing charge keeps the price the merchant approved and still maps by name.
- **What HUI stores (one record per store, as today):** status, tier, interval, cycle end (`currentPeriodEnd`), the subscription id, whether it is a test charge, and the id of a change HUI created that the merchant has not approved yet (D4). Shopify returns amounts with one decimal (`"129.0"`); HUI compares cents. The account's plan stays derived (D7).
- **Webhook `app_subscriptions/update`** (already subscribed) is only a signal to re-read the Admin API. Shopify documents it as "Triggered when the status, or capped amount, of an AppSubscription object is changed".
- **Partner API (`activeSubscription`): not used any more.** On the development store it answered "none" while a Billing API charge was active, so it cannot serve as a fallback. An installed store whose token HUI cannot use (installation status `error`) keeps its stored answer until the token works again. The Partner API code and its settings are removed in plan 11b.

**Cost if wrong:** manual pricing is labelled "legacy" by Shopify, and Shopify App Pricing is "the default for new public apps". If the Partner Dashboard does not let this app select manual pricing, or review pushes back, the fallback is the first revision of this document (Shopify App Pricing plans typed from `shopifyListingPlans()`), which keeps Tasks 1–4 as built. Once an app opts in to Shopify App Pricing it "can't create new recurring application charges using the Billing API", so the pricing method is checked **before** any code (plan 11b, Before executing).

### D1. Which store carries the plan; no second charge (changed; confirmed)

The account's Shopify plan is still **derived**: among the stores linked to the account's sites that hold an active charge, the highest tier wins (tie: the store installed first); that is the "billing store". Plans never add up.

**Changed:** only HUI creates charges, so HUI **prevents** a second one instead of flagging it. The charge module refuses to create a charge in a store when the account already has an active charge in another store; the picker always acts on the billing store (a change of plan replaces that store's charge). An account with no charge and several linked stores is asked which store to bill through (default: the store linked first). A second store's Settings says "Covered by your Pro plan, billed in <billing store>".

A duplicate can still appear (a store that already pays is linked to an account that also pays). The billing page lists it with **"Cancel this store's charge"** (HUI cancels it through the Billing API with a prorated credit) and HUI alerts Edmond once.

### D2. An account that already pays through Stripe links a Shopify store (stands; one addition)

Strict rule unchanged: reads, audits, proposals and drafts run on the Stripe plan; **applying a fix or publishing to the store needs the account's plan to be billed through Shopify** (or the beta list). "Move your plan to Shopify" now opens HUI's picker with the same tier and interval preselected; HUI creates the charge; once it is active and its tier is the same or higher, HUI sets the Stripe subscription to end at its period end and alerts Edmond once for the overlap refund.

**Addition (tie rule, from the Task 4 review):** while a Stripe subscription and a Shopify charge of the **same tier** are both live, the account is billed by Shopify (writes work) but keeps the Stripe plan's site limit until the Stripe subscription ends. So a Stripe Agency account with 14 sites keeps all 14 until its Stripe period ends; then the 4 newest pause. HUI **refuses to create a Shopify Agency charge for an account with more than 10 active sites unless the owner ticks a confirmation** that names the sites that will pause and the date.

### D3. An account on a Shopify plan opens the website's billing or pricing page (changed)

No Stripe checkout and no Stripe portal. `/dashboard/billing` shows: plan, "Monthly" or "Annual", "Billed through Shopify in <store>", sites used, the date the cycle ends, "Changes to <Tier> on <date>" when a downgrade is waiting (D4), and two controls that are HUI's own: **Change plan** (the picker) and **Cancel plan**. Every charge and change is approved on Shopify's confirmation page; cancelling needs no approval. This meets 1.2.3 (upgrade and downgrade without support or reinstall). `/pricing` "Subscribe" for such an account never reaches Stripe: the action creates a Shopify charge or sends the account to the picker.

### D4. Change, cancel, uninstall (changed; confirmed)

- **Upgrade** (a higher tier, or the same tier from monthly to annual): `STANDARD`; immediate once approved; Shopify prorates the charge. Paused sites that fit again resume. (Where Shopify's `STANDARD` itself defers a change, for example a higher tier from annual to monthly, the pending rule below applies.)
- **Downgrade** (a lower tier at any interval, or the same tier from annual to monthly) **takes effect at the end of the current cycle, like Stripe (Edmond's decision):** HUI creates the new charge with `APPLY_ON_NEXT_BILLING_CYCLE`. Shopify's approval page says the new charge "Replaces your previous subscription once your current app subscription billing cycle is complete", and Shopify bills nothing new until then. **But the Admin API reports the new, lower charge `ACTIVE` and the old one `CANCELLED` the moment the merchant approves** (seen live on the development store). The new charge's `currentPeriodEnd` is the **approval** plus 30 days or a year, **not** the old cycle's end, and a further `APPLY_ON_NEXT_BILLING_CYCLE` charge would be due at that date (corrected by the live checks of 2026-12-18). So "the tier is the active charge" would drop the account at once. **HUI therefore keeps the higher tier itself (Ruling R4):**
  - When HUI creates a change of plan it stores the new subscription's id on the store (unapproved; grants nothing), and records the charge in `shopify_created_charges`: its id, plan, interval, replacement behaviour and, later, when HUI knew it had been active.
  - **When a charge is first billed (round 5).** Shopify fixes the replacement behaviour when the approval page is made, but applies it to whatever charge is active at the approval, and several pages can be open at once. So when a charge becomes active HUI applies the recorded behaviour to the charge it **really** replaced. Deferred (`APPLY_ON_NEXT_BILLING_CYCLE` always; `STANDARD` from annual to any 30-day plan or a cheaper annual one): the replaced charge's plan stays to its paid end, and the new charge gives its tier **only from then**, whichever is higher (`billing_bills_from`). At once (`APPLY_IMMEDIATELY`, and `STANDARD` otherwise): the new tier starts now, and a replaced **annual** charge leaves no remainder, because Shopify takes its unused value off or credits it; a replaced higher 30-day charge keeps its cycle (Shopify documents no credit for it). No record: treated as deferred, so a tier is never given before it is billed. HUI does not ask for `APPLY_IMMEDIATELY` on every monthly page.
  - Example: no plan, an Agency monthly page is opened, Starter annual is bought, then the old page is approved. The account has Starter for the paid year and Agency from the day Shopify first bills it; Cancel plan keeps Starter to the end of that year.
  - **Pages approved before HUI reads the first (R29).** When a new charge is active and HUI created others that could have been approved since the last stored answer (made no more than three days before it, never seen active), HUI asks Shopify for their status in one read. `CANCELLED` means approved and then replaced: an unapproved charge can't be cancelled, and HUI marks its own cancels. The rules above are then applied through the chain. Shopify gives neither the approval time nor the cycle end of a cancelled charge, so its cycle is counted from the active charge's approval, the latest it can have been: the next plan may start late by the time between the approvals, never early. With two or more missed charges their order is unknown, and HUI gives only what Shopify bills in every order; that can cost a merchant paid time, and needs three approvals with no read in between. If the status read fails, nothing is stored and the next refresh tries again. A first purchase with no other recent page needs no extra read.
  - **A charge that isn't billed yet pays for nothing:** it gives no tier, site, write access or remainder (cancel or uninstall), and it never ends a card plan. A charge that replaced one still waiting is billed no earlier than the end of that one's own period, so two lower-plan pages approved in a row leave the account with no plan between the paid end and the first bill (R28 closed). The Billing page then says "<Tier> starts on <date>", with Cancel and the picker; any other plan chosen then starts, and is charged, that day.
  - When a later Admin API read shows a newly active charge that waits for the one HUI had stored for the store, **whether or not it is the pending id** (the merchant can approve an old page, R23), HUI grants the account a **plan remainder** (the same record as after a cancel or uninstall) for the **old** tier and interval, ending at the **old** stored cycle end. Both values come from HUI's own earlier Admin API read, never from a form, URL or webhook. The usual guards apply: the end must be in the future and at most 366 days ahead. A stored end that has passed is rolled forward by the old charge's own interval (30 days, or one calendar year) up to the day the new charge was approved (its own period end less 30 or 365 days), not to the day HUI reads it: a charge replaced before its cycle ended never renewed; the new charge's period end is never used for it (R24). Never for a test charge (R21), a duplicate in another store, or a store that moved to another account.
  - Entitlement is, as everywhere, the best of the active charge and the unexpired remainders: the account keeps the higher tier, its sites and its article allowance until that end, then the daily sweep ends the remainder, the tier drops and `enforceSiteLimit` pauses the newest sites over the limit. Nothing is deleted.
  - The billing page shows the higher tier and **"Changes to <Tier> on <date>"**.
  - A later **upgrade** (a new active charge that is not a downgrade) clears the remainder. A second downgrade keeps the better of the existing remainder and the tier being left. A change the merchant declines or never approves leaves nothing behind.
  - **What a choice is compared with (R24):** the better of the live charge and the store's unexpired remainder. At or below it the change waits; above it, it starts on approval.
  - **One waiting change at a time (R26, replaces R25):** while an approved change waits for the paid time to end, every other change at or below the paid plan is refused, the undo included: "Your plan changes to <Tier> on <date>. You can choose another plan then." (", billed monthly" after the date when only the billing period changes). The picker disables those plans. Shopify would start such a change at the end of the waiting charge's own period (counted from its approval), so it would fall inside the paid time or leave the plan unpaid in between. A higher plan (starts and is charged now) and Cancel plan stay available. After the date the live charge is the baseline. Paid time left after a cancel, with no live charge, is different: a plan chosen then is charged that day.
  - **Unapproved charges (R23):** Shopify refuses to cancel one (`InvalidTransitionError`), so HUI never asks. It bills nothing and expires, and it never blocks Cancel plan, another choice or "keep my current plan" ("Your plan stays <Tier>. The change you didn't approve expires on its own."). **Deleting an account or removing a site** asks Shopify which charge is active in every installed store concerned, whatever HUI has stored. Account deletion cancels it and confirms; site removal is refused while the store carries a charge. When Shopify can't be asked, both are refused only while a charge may exist: one stored as active, an unapproved one less than 48 hours old (R27), a cancel never confirmed, or a duplicate not known to have ended. A store with none of those never blocks, and one HUI was uninstalled from isn't asked. The 48-hour hold on the account's other stores for an unapproved first charge stays.
  - Cancelling a charge that is already cancelled succeeds, so after every accepted cancel HUI checks that no other charge is active before it counts the plan as cancelled.
  - If live stores turn out to keep the old charge active until the cycle end (the behaviour was seen on a test charge), the same rules still give the right answer: the new charge becomes active when the old end has passed, so no remainder is granted and the tier drops then.
- **Cancel in HUI (confirmed):** HUI cancels the active charge at once, without proration (an unapproved change is left to expire) (the Billing API's cancel stops future billing; a credit is issued only if the app asks for proration), **and keeps the account's plan as a paid remainder until the stored cycle end** (during a waiting downgrade the remainder for the higher tier is already there and stays to the same date)**: the merchant is not billed again and keeps what was paid for. Choosing a plan again before that date starts a new charge and cycle that day; the picker says so.
- **Uninstall of the billing store:** Shopify's docs: "When an app is uninstalled, Shopify automatically cancels the subscription" and "A credit isn't applied to cover the cost of the rest of the billing period". The account therefore **keeps its plan until the stored cycle end, then drops** (Edmond's decision, unchanged). The end date is the `currentPeriodEnd` HUI stored at its last Admin API check; after an uninstall there is no token, so nothing can be asked. A stored end that has passed is rolled forward by the charge's own interval, as for a downgrade: Shopify renewed it since HUI last read the store (a store with a broken token is never read again). Not when a cancel of that charge was asked for, nor for a test charge. No stored end date, or one more than 366 days ahead → no remainder. The uninstall also forgets the charges HUI created there and the unapproved one, so a reinstall holds no other store back.
- **The remainder record** is as before: account, tier, interval, end date, store name; kept apart from the installation because `shop/redact` deletes that 48 hours after uninstall (redact blanks the store's name on the record). It gives the account's entitlement and writes to the account's **other** stores; the uninstalled store's own site carries on as a plain site and nothing is written to it. It is checked against its end date on every read; a daily sweep deletes ended records and re-applies the site limit. Linking that store to another account deletes the first account's remainder; a new active charge on the same account replaces it.
- **A charge that ends any other way** (Shopify reports it cancelled, expired or frozen without an uninstall or a cancel in HUI): the plan ends when HUI reads that; no remainder.
- **Disconnect in HUI Settings** (app stays installed, charge keeps running): no remainder; the note says the store still pays and offers "Cancel plan".

**Cost if wrong:** a yearly plan uninstalled in month one leaves the account on that plan for up to eleven more months (it was paid for). If Edmond refunds a merchant by hand, he also deletes the remainder record.

### D5. Charge catalog and consistency check (rewritten)

There are no plan handles and no Partner Dashboard plans. `PLANS` is the only place a price, site count or article count is written. One function builds the Billing API input for a tier and interval from `PLANS`; one function maps a charge read from Shopify back to a tier (D12). A test pins both to `PLANS`, so the charge a merchant approves is the price `/pricing` shows by construction.

The App Store listing has a pricing section that is typed by hand (display text only, it creates no charge). `shopifyListingPlans()` stays as the generator of that text; §7's table is its output.

`SHOPIFY_PLAN_HANDLES`, `planFromShopifyHandle` and the `internal` handle (Task 1) are replaced in Task 5.

### D6. Agency through Shopify: 10 sites (stands)

Hard limit of 10. "Add a site" at the limit: **"Your Agency plan is billed through Shopify and covers 10 sites. Pause or remove a site to add another. Need more than 10? Email hello@huiformula.com."** An eleventh store linked from Shopify is added paused. A larger plan for a named account later is a charge HUI creates at a custom price; not in this plan.

### D7. Data model (changed)

The billing source is still derived on every read from `subscriptions` (Stripe), `shopify_installations` through the account's live Shopify links, and the plan-remainder records. "One plan record per account" is met by one derived answer, not a new table that could drift.

Migration **0023 `shopify_plan_sync`** has not been applied to production, so Task 5 **regenerates it** (drizzle-kit) instead of adding 0024: `shopify_installations` gets `billing_interval`, `billing_period_end`, `billing_subscription_id`, `billing_test`, `billing_pending_subscription_id`; the columns `billing_pending_plan` and `billing_pending_interval` added by Task 5 (`78fb519`) are dropped again in Task 7 (the tier kept during a downgrade is a plan remainder, not a column); the column `billing_cancel_at_period_end` from the first version is dropped (a charge HUI creates has no such state: a cancelled plan is a remainder); `shopify_plan_remainders` is unchanged. `billing_plan` now holds the tier (`starter`, `pro`, `agency`). Plan 9 keeps 0024.

### D8. Per-site entitlement, Option A, the free AI key (stands)

Per-site Shopify entitlement removed; every site counts toward the account's one plan; `shopifyWriteAllowed` = the account's plan is billed through Shopify (active charge or remainder) or the owner is on the beta list; the house AI key rule is "has paid access".

### D9. Edmond's own stores, reviewers and partner testing (changed)

Manual pricing has no "free for partners and developers" switch and no private plans. Instead:

- **Development stores** (Shopify's own answer `shop.plan.partnerDevelopment`, read with the store's token when the charge is created): HUI creates the charge with `test: true`. The merchant approves it as usual and is never billed. This covers reviewers, other partners and Edmond's development stores, with any tier.
- **A test charge covers that store's own site only (Edmond, 2026-12-18; Ruling R22).** Anyone can create a development store for free, so a test charge never gives a tier, a site allowance or HUI's house AI key to any other site of the account.
  - An account with a real plan (a card plan, a real Shopify charge, paid time left) or on the beta list: the test charge adds nothing to the tier, the limit or the allowances. It only allows writes to its own store.
  - An account with nothing but a test charge has the chosen tier with a site limit of 1, and the one active site is the development store's own, whatever its age. Other sites are paused, never deleted. Adding one is refused: "Your plan is a test charge on a development store, so it covers that store only. Choose a paid plan to add other sites."
  - Real and test charges never block or duplicate each other: one real charge per account, and one test charge per account. Before HUI refuses a store because of another one, it asks Shopify which kind each takes; a store with a waiting charge that can't be asked still holds (48 hours at most).
  - A test charge leaves no paid time (R21), clears none, and never ends a card plan.
  - The billing page, the picker and Settings say "Test charge: this development store is not billed. It covers this store only."
- A test charge counts as a plan **only** while Shopify still says the store is a development store. The flag never comes from a form field or URL.
- **Edmond's live stores** (Snack Plushies): the existing beta list (Agency limits, writes allowed, no charge). No new comp flag. **Confirmed by Edmond.**

**Cost if wrong:** none in money. If Edmond wants a non-beta account comped, that needs a flag that does not exist yet.

### D10. A merchant who came from Shopify never reaches Stripe checkout (changed: simpler)

Definition unchanged: an account is on the **Shopify route** when its plan is billed through Shopify (charge or remainder), or it has a live Shopify-linked site and no Stripe subscription, or the browser holds an unexpired store pass.

**Changed:** every "choose a plan", "see plans", "upgrade" or "reactivate" link in the signed-in app goes to **HUI's own plan picker** (`/dashboard/billing/plan`), not to a Shopify-hosted page and not to `/pricing`. The picker shows the three plans from `PLANS` with a monthly/annual switch. Its one action routes by the account's route: Stripe route → Stripe Checkout (or the existing plan change); Shopify route → a Shopify charge and Shopify's approval page. For the Shopify route the picker shows Shopify terms: Agency is 10 sites, no "+$19 per extra site", no done-for-you offer, and "You approve the charge in Shopify". An account with only a store pass is sent to link the store first.

The public `/pricing` page stays for visitors; its Subscribe action uses the same routing, so a hand-posted form cannot open Stripe Checkout for a Shopify-route account. One function (`planDestination`) decides the link, and a test fails when a signed-in component links to `/pricing` directly.

A Stripe subscriber who links a store keeps its Stripe billing page; it is offered "Move your plan to Shopify" (D2), never a new Stripe purchase.

### D11. No free trial (stands)

`trialDays` is never sent. A refund within 14 days is issued by hand from the Partner Dashboard. The listing states no trial and no guarantee.

## 3. Data model

- `shopify_installations`: `billing_status` (unchanged), `billing_plan` (tier), `+ billing_interval`, `+ billing_period_end`, `+ billing_subscription_id text null`, `+ billing_test boolean not null default false`, `+ billing_pending_subscription_id text null` (a change HUI created that is not approved yet; grants nothing).
- `shopify_plan_remainders`: `id`, `account_id`, `shop_domain` and `shop_name` (nullable, blanked by redact), `plan`, `interval`, `ends_at`, `created_at`. One kind of record for three cases: after an uninstall, after Cancel plan, and the higher tier kept during a downgrade (the store is then still installed with a lower active charge).
- `shopify_installations` also has `billing_bills_from` (when Shopify first bills the active charge, if later than its approval) and `billing_duplicate_id` (a duplicate charge not known to have ended).
- `shopify_created_charges`: `id` (subscription id), `shop_domain` (deleted with the installation), `plan`, `interval`, `replacement_behavior`, `seen_active_at` (nullable), `created_at`. One row per charge HUI creates, so several open pages per store are told apart. It grants nothing: a created charge counts only when the Admin API reports it active.
- Derived in code: the account's Shopify plan = the best of its active charges among live links and its unexpired remainders. Combined entitlement: Stripe and Shopify both live → the higher tier; equal tiers → Shopify, with the Stripe site limit while the Stripe subscription lives (D2). Beta last.

## 4. Flows

1. **New merchant, one store.** Install → sign in → link → HUI's picker → Pro, annual → HUI creates the charge → Shopify's approval page → return link → HUI reads the Admin API → account is Pro → first audit starts.
2. **Second store, same account.** Install → link → no plan step: "Covered by your Pro plan, billed in <first store>". Over the limit → added paused.
3. **Stripe customer links a store.** Reads work → Apply says "Move your plan to Shopify" → picker with the same tier → charge approved → Stripe set to end at period end, Edmond alerted → writes work.
4. **Change plan.** Billing page → Change plan → picker → approve in Shopify → an upgrade applies at once; a downgrade shows "Changes to <Tier> on <date>" and applies at the end of the cycle.
5. **Cancel.** Billing page → Cancel plan → charge cancelled → plan stays until the cycle end → then none (or Stripe).
6. **Uninstall the billing store.** Webhook → remainder to the stored cycle end → the store's site continues as a plain site → on the end date the plan drops.

## 5. Edge cases

- **Merchant declines on Shopify's page:** Shopify sends them to the Shopify admin; nothing changes in HUI. An unapproved charge expires after two days.
- **Return link opened by anyone, any number of times:** HUI re-reads the Admin API for that store (rate limited as today) and stores only its answer.
- **Admin API down, or the token broken:** the stored answer stands.
- **Charge name HUI does not know:** price match, else Starter.
- **Shopify Starter plus Stripe Agency:** the account has Agency (Stripe) and may write to Shopify; HUI does not end Stripe (Shopify tier is lower); the billing page shows both.
- **Development store becomes a paying store** (transferred to a merchant): its test charge stops counting; Settings asks to choose a plan.
- **Uninstall or Cancel while a downgrade is waiting:** the remainder for the higher tier stays to the cycle end (a new remainder never replaces a better unexpired one for the same store); the lower charge is cancelled (by Shopify on uninstall, by HUI on Cancel) and never bills.
- **Store frozen by Shopify for non-payment:** charge status `FROZEN` → no plan until Shopify reactivates it.
- **A remainder and a new charge, a Stripe plan, or another store:** the higher tier wins, as everywhere.
- **Uninstall, reinstall, relink before the cycle ends:** the remainder keeps the tier (and writes to the relinked store) until it ends or a new charge replaces it.
- **Beta accounts:** unchanged. **Founding Agency discount:** not available through Shopify; the move screen says so.

## 6. What changes in the connector spec

As listed in the first revision (access gate, non-goals, §3 Billing, §9 Data model, §10 Settings, Open decisions 2 and 3), plus: every mention of "Shopify App Pricing", "plan page", "welcome link" and "plan handle" becomes "a charge HUI creates through the Billing API", "HUI's plan picker", "return link" and "tier"; the Partner API is no longer used.

## 7. App Store and listing impact

- **Pricing section (4.2.1: "Ensure your pricing information includes all pricing options such as, free trial time and charge details"):** typed by hand in the listing, copied from `shopifyListingPlans()`:

| Plan | Monthly | Yearly | Sites | Articles per site per month |
|---|---|---|---|---|
| Starter | $49 | $490 | 1 | 8 |
| Pro | $129 | $1,290 | 5 | 20 |
| Agency | $279 | $2,790 | 10 | 30 |

  No free trial. "One plan covers your whole HUI account: this store and your other sites, up to the plan's site count." "AI work runs on your own AI provider key; your provider bills that usage separately." When a price changes in `PLANS`, the listing text is edited the same day (the only manual copy of a price). The requirements page has no separate rule that listing prices must equal the charge; 4.2.1's "accurate" covers it.
- No prices outside the pricing section (4.2.2, 4.2.3). No "+$19 per extra site" in the listing.
- **1.2.2** ("accept, decline and request approval for charges again on reinstall"): accept and decline happen on Shopify's page; after a reinstall and relink the store has no charge, and HUI shows the picker again.
- **1.2.3:** Change plan and Cancel plan on HUI's billing page.
- **Reviewer path:** the reviewer's development store gets a test charge (D9): choose plan in HUI → approve in Shopify → back in HUI with the plan active → change plan.

## 8. Partner Dashboard setup (Edmond)

App "HUI" (id `460680069121`).

1. **Done 2026-12-16** (the app is on manual pricing; keep it there): Distribution → Shopify App Store listing → Manage listing (or Manage submission) → Pricing details → Manage → **Settings → Pricing method → "Manual pricing (legacy)"**. Do not create a Shopify App Pricing plan and do not click "Switch" to Shopify App Pricing. If manual pricing cannot be selected, stop and tell the builder (D12 fallback).
2. In the listing's pricing details, type the three plans from the §7 table (display text), no free trial, and the two shared sentences.
3. Nothing else: no plan handles, no welcome link, no private plan. The `app_subscriptions/update` webhook is already in `shopify/shopify.app.toml`.
4. After deploy, on the development store: choose Pro in HUI, approve the test charge, confirm the billing page says "Billed through Shopify in <store>", the test-charge line and "1 of 1 site" (a test charge covers that store only, D9); change to Agency (applies at once) and to Starter ("Changes to Starter on <date>"); cancel; uninstall. Compare the amount on each Shopify approval page with `https://huiformula.com/pricing`.

## 9. Delivery and success criteria

Delivered by plan 11b, deploy order migration → worker → web.

Done when, on the development store: choosing Pro in HUI and approving it in Shopify makes the account Pro with 5 sites; the amount Shopify shows equals `/pricing`; a second linked store needs no plan and cannot be charged; a WordPress site on the same account runs on that plan; Agency refuses an eleventh site with the D6 message; a downgrade waits for the end of the cycle with "Changes to <Tier> on <date>" shown, then pauses the newest sites, and an upgrade resumes them at once; Cancel plan and uninstall each leave the plan in place until the stored cycle end and then drop it; no link in the signed-in app leads a Shopify-route account to `/pricing` or Stripe; a Stripe-only account cannot apply to a store until its plan is moved; and `pnpm test` is green.
