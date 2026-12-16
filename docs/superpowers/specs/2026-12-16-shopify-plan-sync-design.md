# HUI — Shopify plans are HUI account plans — Design addendum

Status: **decisions confirmed by Edmond on 2026-12-16** (D1–D3, D5–D10 as recommended; D4 and D11 changed, see each). Addendum to `2026-12-15-shopify-connector-design.md` (the "connector spec"). Where the two disagree about billing, this document wins; everything else in the connector spec stands. Implementation plan: `docs/superpowers/plans/2026-12-16-hui-plan-11b-shopify-plan-sync.md`.

## 1. Goal

Edmond's decision of 2026-12-16 (binding):

- Shopify App Pricing carries the same three plans at the same prices as huiformula.com: **Starter $49/mo (1 site), Pro $129/mo (5 sites), Agency $279/mo (10 sites)**; annual is 2 months free ($490, $1,290, $2,790 a year).
- A plan bought in a store is the **HUI account's plan**. Pro bought in a store gives the account Pro: 5 sites (that store plus 4 more of any kind: other Shopify stores, WordPress, plain sites), with the same limits as Pro bought on the website (20 articles per site per month, and so on).
- **One plan per account**, billed by Shopify or by Stripe.
- **Agency through Shopify stops at 10 sites.** No Shopify usage charges for extra sites. A clear message at the limit.

This replaces the connector spec's Open decision 2 recommendation (one $49 plan per store), changes Open decision 3, and ends the "Option A" ruling (every Shopify-linked site sits outside the Stripe site count).

What is built today (and deployed): a store's Shopify plan pays for that one site at Starter limits; the account's Stripe plan is separate; Shopify-linked sites are left out of every site count. No Shopify plan exists yet in the Partner Dashboard, and one development store is installed, so nothing has to be migrated for customers.

## 2. Decisions (all confirmed by Edmond on 2026-12-16)

D1, D2 (strict), D3, D5, D6, D7, D8, D9 and D10 were confirmed as recommended. **D4** was changed: the paid remainder is honoured after the billing store is uninstalled. **D11** was changed: no trial on the Shopify plans. "Recommended" below reads as "decided" except where a decision says otherwise.

### D1. Which store carries the plan, and double billing

Shopify bills per store, so an account with several stores can end up with several Shopify subscriptions.

**Recommended:** the account's Shopify plan is **derived, not stored**: among the stores linked to the account's sites whose Partner API answer is "active", the **highest tier wins** (tie: the store installed first). That store is the "billing store". Plans never add up: two stores on Starter give the account Starter, not 2 sites.

Prevention, since Shopify hosts the plan page and HUI cannot block it:
- A second store's Settings and link page show "Covered by your Pro plan, billed in <billing store>" and **no** "Choose a plan" button.
- If a merchant buys in a second store anyway, the billing page lists it under "You are paying for HUI in more than one store" with a link to that store's Shopify plan page to cancel it. HUI sends one operator alert so Edmond can credit the overlap by hand.

**Cost if wrong:** a merchant who wanted "first store that paid keeps the plan" sees the billing store switch when a second store buys a higher tier (harmless: they get the higher tier). Stacking plans (2 × Starter = 2 sites) would need a different model; it is not offered.

### D2. An account that already pays through Stripe links a Shopify store

Requirement 1.2 says: "Apps that use off-platform billing cannot be distributed through the Shopify App store" (and 1.2.1: any app charges must go through Shopify App Pricing or the Billing API). Nothing in 1.2 makes an exception for a customer who already pays the developer elsewhere.

**Recommended (strict): what HUI does *through the app* is only unlocked by a plan billed in Shopify.**
- The store can be linked. Its site counts toward the Stripe plan's site limit like any other site, and HUI reads it, audits it, proposes fixes and drafts articles on the Stripe plan (that is the website product working on a public URL).
- **Applying a fix or publishing an article to the store needs the account's plan to be billed by Shopify** (or the beta list). Until then the queue says so, with one button: "Move your plan to Shopify".
- Moving: the owner picks the **same tier** on that store's Shopify plan page. When HUI sees it active and the Shopify tier is the same or higher, HUI sets the Stripe subscription to **end at the period end** (reversible, no money moves) and alerts Edmond once so he can refund the overlap by hand. Until Stripe ends, the account has the higher of the two tiers, never the sum.
- An account whose only sites are Shopify stores never sees Stripe checkout: the website sends it to the store's plan page.

**Review risk:** low for the strict rule: every charge that unlocks the app's writes is a Shopify charge. Medium to high for the alternative ("the Stripe plan covers the store, no Shopify charge"): that is off-platform billing for an app-store install, and the penalty is rejection or delisting. If Edmond wants the lenient rule for agencies, ask Partner Support in writing first; the code change is one function (`shopifyWriteAllowed`).

**Cost if wrong (strict):** an agency on Stripe must move its plan to Shopify before its first Shopify write, and pays twice for part of a period until Edmond refunds. A Stripe Agency account with more than 10 sites cannot move without pausing sites (D6).

### D3. An account on a Shopify plan opens the website's billing or pricing page

**Recommended:** no Stripe checkout and no Stripe portal. `/dashboard/billing` shows: plan, "Monthly" or "Annual", "Billed by Shopify in <store name>", sites used, "Ends at the end of the billing cycle" when a cancellation is scheduled, and one button, "Manage plan in Shopify" (that store's plan page). `/pricing` "Subscribe" for such an account goes to `/dashboard/billing` instead of Stripe. Upgrades, downgrades and cancellation all happen on Shopify's page (1.2.3: no support contact, no reinstall).

**Cost if wrong:** none in money; a merchant who prefers a card on file with HUI cannot have it while a store is linked.

### D4. Uninstall, cancel, downgrade

HUI follows the Partner API's `activeSubscription`, as today:
- **Downgrade:** Shopify applies a lower-priced plan at the end of the cycle; HUI sees the new tier then (webhook, Settings, daily sweep) and `enforceSiteLimit` pauses the newest sites over the new limit, exactly as a Stripe downgrade does. Nothing is deleted.
- **Upgrade:** immediate; paused sites that fit again resume.
- **Cancel:** Shopify keeps the subscription to the end of the cycle; then the account has no plan (or the next store's, or Stripe's). As with a cancelled Stripe plan, sites are not paused, they simply stop running; data is kept.
- **Uninstall of the billing store (Edmond's decision, replaces the first draft's "ends at once"):** the account **keeps its plan until the end of the cycle Shopify already billed, then drops.** Shopify itself schedules the subscription to end at the cycle's end on uninstall, so the merchant has paid for that time.
  - **Where the end date comes from:** every successful Partner API check stores the current cycle's end (`activeSubscription.currentBillingCycle`) on the installation. At uninstall HUI asks the Partner API once more (best effort, no store token needed): "active" → that answer's cycle end; "no subscription" (Shopify ended it at once, for example with a refund) → no remainder; the API fails → the end date stored at the last check. No stored end date, or one in the past → no remainder.
  - **Where it is kept:** a small account-level record ("plan remainder": account, tier, interval, end date, store name), because uninstall disconnects the site and `shop/redact` deletes the installation 48 hours later. `shop/redact` blanks the store's name and address on the record; the tier and end date (HUI's own billing fact) stay.
  - **What the remainder gives:** the account's entitlement, exactly as if the store still paid: the tier's site limit and article allowance, daily checks, proposals, the AI key rule, and writes to the account's **other** Shopify stores and WordPress sites. The **uninstalled store's own site** carries on as a plain site (crawl, audits, daily checks, article drafts, fixes shown as manual steps); **nothing is written to that store**: HUI has no token and the connection is disconnected.
  - **How it ends:** access is checked against the end date on every read, so it stops on time with no job. A daily sweep then deletes ended records and re-applies the site limit (which matters when a lower plan remains, from another store or Stripe).
  - **One store, one account at a time:** linking that store to a *different* account (after a reinstall) deletes the first account's remainder; relinking it to the same account replaces the remainder with the live plan.
- **Disconnect in HUI Settings** (the app stays installed and keeps billing): no remainder. The store still pays and can be relinked at any moment, and the Disconnect note says: "This store carries your HUI plan. Disconnecting it ends the plan for your other sites until you connect it again; cancel the store's plan in Shopify if you no longer want it."
- **Cancel without uninstall:** already honoured: Shopify reports the plan active (with "ends at the end of the cycle") until the cycle ends.

**Cost if wrong:** a yearly plan uninstalled in month one leaves the account on that plan for up to eleven more months with no store attached (it was paid for). If Shopify ended the subscription at once and the Partner API could not be asked, HUI may honour a cycle Shopify refunded; Edmond can end a remainder by deleting its record. A merchant who disconnects (not uninstalls) the billing store loses the plan on other sites until relinking.

### D5. Plan handles, one source of truth, consistency check

Shopify App Pricing has **one plan with a monthly price and a yearly price** (the merchant toggles); the Partner API reports the plan's handle (`items[].handle`) and the interval separately (`billingPeriod`). So handles are per tier, not per interval.

**Recommended handles (exact):** `starter`, `pro`, `agency`, plus the private plan `internal` (D9). `starter-monthly` / `pro-annual` style handles are not needed; if the Partner Dashboard forces a suffix, HUI also accepts `<tier>-monthly`, `<tier>-annual`, `<tier>-yearly`.

**Single source of truth:** `PLANS` in `src/lib/billing/plans.ts` (already used by Stripe catalog setup and the pricing page). Added there: the handle → tier map and a `shopifyListingPlans()` function that returns the exact rows Edmond types into the Partner Dashboard (name, handle, monthly, yearly, sites, articles). Tier limits (site limit, articles per site) come only from `PLANS` for both billing sources; the only Shopify difference is Agency's cap (D6).

**Consistency check:** a test pins `shopifyListingPlans()` to `PLANS`; the §7 table below is generated from it; the pricing page already renders from `PLANS`. An active store whose handle HUI does not recognise gets **Starter** and one log line (shop only), so a typo in the dashboard never locks out a paying merchant. Shopify's API does not expose the listing's prices to HUI, so the last step is manual: after saving the plans, Edmond compares the Shopify plan page of the development store with `/pricing`.

**Cost if wrong:** a handle typo gives a Pro or Agency buyer Starter limits until the handle is fixed (visible on the billing page and in the log).

### D6. Agency through Shopify: 10 sites

**Recommended:** an Agency plan billed by Shopify has a hard limit of 10 sites. "Add a site" at the limit says: **"Your Agency plan is billed by Shopify and covers 10 sites. Pause or remove a site to add another. Need more than 10? Email hello@huiformula.com."** No confirm-extra-site dialog, no Stripe quantity. Linking an eleventh store from Shopify still completes (an install must never dead-end), but that site is paused with the usual "Paused: over your plan's site limit" badge.

Later, without code: a **private** Shopify plan for a named store (for example `agency-20` at $469) once HUI maps its handle; not in this plan.

**Cost if wrong:** agencies over 10 sites must stay on Stripe (and then cannot write to Shopify stores, D2) or wait for a private plan.

### D7. Data model

**Decided:** the billing source is still **derived** on every read, from `subscriptions` (Stripe), `shopify_installations` joined through the account's live Shopify links, and the new plan-remainder records (D4). There is no account-level "current plan" column to drift. Migration **0023 `shopify_plan_sync`** adds three columns to `shopify_installations` (`billing_interval`, `billing_cancel_at_period_end`, `billing_period_end`) and the table `shopify_plan_remainders`. Plan 9's reserved migration moves from 0023 to **0024**.

**Cost if wrong:** one or two more joins on entitlement reads (small). The alternative, an `account_plans` table written by both the Stripe mirror and the Shopify check, is a second place that can drift.

### D8. The per-site entitlement, Option A, the free AI key

- **Per-site Shopify entitlement is removed.** `getSiteEntitlement` / `getSiteEntitlementById` stay as names (many callers) but return the account's entitlement. `Entitlement.source: "shopify"` now means "the account's plan is billed by Shopify", with the real tier and limits.
- **Option A is withdrawn.** Every site counts toward the account's one plan, Shopify-linked or not. The `shopifyLinkedSite` exclusion goes from `enforceSiteLimit`, "Add a site", the Stripe active-site count and the Agency extra-site quantity.
- **`shopifyWriteAllowed`** becomes: the account's plan is billed by Shopify (any linked store active), or the owner is on the beta list (D2).
- **House AI key:** unchanged in effect. An account with paid access from any source (Stripe, Shopify, beta) runs on its own key, or on HUI's free key while it has none, with the same monthly token cap. `hasAnyShopifyPaidSite` is deleted; the rule is now just "has paid access".
- **Trial:** none (D11).

**Cost if wrong:** a Stripe account that linked unbilled stores under Option A (none exist in production) would see those sites start counting.

### D9. Edmond's own stores and partner testing

**Recommended:** every public plan is marked "free for partners and developers" (reviewers and other partners' development stores can test for free). One **private** plan `internal` at $0, offered only to stores Edmond names (Snack Plushies); HUI maps it to Agency limits (10 sites).

**Cost if wrong:** none; Edmond's accounts are also on the beta list.

### D10. A merchant who came from Shopify never reaches Stripe checkout

Requirement 1.2 again: a merchant who installed from Shopify must not be offered a card charge on huiformula.com. Today four links still lead there (found by the App Store requirements pass, `docs/shopify/app-store-listing.md`): the billing page's "Choose a plan" → `/pricing` (`src/components/billing/overview.tsx:113`, reached from the sidebar's Billing link), "Choose a plan" / "Upgrade to add more" in the add-site form (`src/components/dashboard/add-site-form.tsx:21`, `:30`), "See what is coming" on an unpaid site's report (`src/components/report/report-view.tsx:163`) and "See plans" on a skipped audit (`src/components/audit-progress.tsx:201`). The locked tab and the unpaid Settings card (`locked-tab.tsx:32`, `settings-content.tsx:275`) have the same link.

**Recommended rule:** an account is on the **Shopify route** when its plan is billed by Shopify, or it has a live Shopify-linked site and no Stripe subscription, or the browser holds an unexpired store pass (installed, not linked yet). For such an account:
- every "choose a plan", "see plans", "upgrade" or "reactivate" link in the signed-in app goes to **Shopify's plan page** for the billing store (else the oldest linked store, else the store in the pass), with Shopify wording ("Choose a plan in Shopify", "Upgrade in Shopify");
- when no plan-page URL can be built, the link goes to `/dashboard/billing`, which itself shows only the Shopify option (D3);
- `/pricing` stays a public page, but its "Subscribe" action refuses and redirects (D3), so a hand-typed URL or a stale tab cannot open Stripe Checkout.

One function decides the destination (`planDestination`), and a test fails when a signed-in component links to `/pricing` without going through it.

An account with a Stripe subscription that links a store keeps its Stripe billing page (it is an existing website customer); it is not offered a *new* Stripe purchase, only "Move your plan to Shopify" (D2).

**Cost if wrong:** a Shopify merchant who also wants to pay by card for non-Shopify sites cannot while a store is linked. Leaving the links as they are risks a review rejection under 1.2.

### D11. No free trial on the Shopify plans

**Decided by Edmond (the first draft recommended a 14-day trial):** the Shopify plans have **no free trial**, the same terms as the website: the free audit is the trial, and a merchant who asks within 14 days is refunded **by hand from the Partner Dashboard**. This also supersedes the connector spec's Open decision 2 trial recommendation. Every plan's trial length in the Partner Dashboard is 0 days.

Consequences: Shopify and website terms are now identical (price, sites, articles, no trial). The listing's pricing section states no trial; it does not advertise the money-back promise as a guarantee (the listing rules forbid guarantees), so the promise lives on huiformula.com and in support replies. Reviewers and other partners still test for free because every public plan is "free for partners and developers" (D9).

**Cost if wrong:** fewer installs convert than with a trial (Shopify's best-practice page suggests one), and each refund is manual. Adding a trial later is a Partner Dashboard change with no code: HUI already treats a Shopify trial as an active plan.

## 3. Data model

- `shopify_installations`: `+ billing_interval text null` (`"month" | "year"`), `+ billing_cancel_at_period_end boolean not null default false`, `+ billing_period_end timestamptz null` (end of the cycle Shopify has billed; null when unknown). `billing_plan` keeps the raw handle; `billing_status` unchanged.
- New table `shopify_plan_remainders`: `id`, `account_id` (not null, indexed), `shop_domain` and `shop_name` (nullable; blanked by `shop/redact`), `plan` (tier), `interval`, `ends_at` (not null), `created_at`. At most one row per account and store. Deleted with the account.
- No change to `subscriptions`, `sites`, `connections`, `user`.
- Derived, in code (`src/lib/billing/shopify-account-plan.ts`): the account's Shopify plan = the best of its active stores among live links (D1) and its remainders whose `ends_at` is in the future (D4).
- Combined entitlement: Stripe subscription and Shopify plan both live → the higher tier; equal tiers → Shopify. Beta stays last, as today.

## 4. Flows

1. **New merchant, one store.** Install from Shopify → OAuth → sign in → link → "Choose a plan in Shopify" → picks Pro → welcome link `https://huiformula.com/api/shopify/billing/return` → HUI asks the Partner API, stores handle and interval → account is Pro → first audit starts → the merchant can add 4 more sites from the dashboard.
2. **Second store on the same account.** Install → link → no plan step: "Covered by your Pro plan, billed in <first store>"; the site counts as one of the 5. Over the limit → the site is added paused, with the upgrade link to the billing store's plan page.
3. **Stripe customer links a store.** Link → site counts toward the Stripe plan → reads and proposals work → Apply says "Move your plan to Shopify" → owner picks the same tier in the store → HUI schedules the Stripe plan to end, alerts Edmond → writes work.
4. **Shopify-plan account on the website.** Billing page shows "Billed by Shopify in <store>"; pricing "Subscribe" leads there, not to Stripe.
5. **Upgrade / downgrade / cancel** on Shopify's plan page → webhook or welcome link → Partner API re-check → tier change → `enforceSiteLimit`.
6. **Uninstall the billing store** → HUI records the remainder (tier, end of the billed cycle) → the account keeps the plan until that date; the store's own site continues as a plain site with no writes → on the end date the next-best store or Stripe plan takes over, else the account has no plan (data kept).

## 5. Edge cases

- **A store pays before it is linked** (plan page opened from the listing): nothing is granted until a signed-in account links it; linking then applies the plan.
- **Two stores, two accounts:** unrelated; a store is linked to one site of one account.
- **Partner API down:** the stored answer stands (unchanged rule), so tiers neither rise nor fall on an outage.
- **Tier change with the same status** (Starter → Pro, both "active"): today only a status change re-applies the site limit; now a handle or interval change does too.
- **Unknown handle, active:** Starter (D5). **Empty handle:** Starter.
- **Shopify Starter plus Stripe Agency:** the account has Agency (Stripe) and may write to Shopify (a Shopify plan is active). HUI does not auto-end Stripe here because the Shopify tier is lower; the billing page shows both and says which to cancel.
- **Stripe Agency with 14 sites moves to Shopify Agency:** when Stripe ends, the 4 newest sites pause. The move screen warns before the owner leaves for Shopify.
- **Linked store, no plan anywhere:** the site exists, nothing runs, Settings shows "Choose a plan in Shopify" (unchanged).
- **Uninstall, then reinstall and relink before the cycle ends:** the live plan (if the store pays again) replaces the remainder; if the store has no plan yet, the remainder keeps the account's tier and, because it is a Shopify-billed plan, writes to the relinked store work until it ends.
- **Uninstall with a remainder, then the same store is linked to another account:** the first account's remainder is deleted.
- **A remainder and a Stripe plan, or another paying store:** the higher tier wins, as everywhere.
- **Beta accounts:** unchanged (Agency limits, 10 sites, may write without a plan).
- **Founding Agency discount (Stripe coupon):** not available through Shopify; the move screen says the discount is lost.

## 6. What changes in the connector spec

- **Revision table, "Access gate" row:** now "one plan per HUI account, billed by Shopify or Stripe; writes through the app need the plan to be billed by Shopify".
- **Non-goals:** "mirroring HUI's Pro and Agency tiers inside Shopify" is removed (it is now the design). Usage-based Shopify charges stay a non-goal.
- **§3 Billing:** "per store" becomes "per account, carried by one store" (D1); "What the plan unlocks" becomes the tier's limits for the whole account; the sentence "That site does not count against the account's Stripe site limit" is deleted.
- **§9 Data model:** "Entitlement becomes per site" and "Sites paid for through Shopify are left out of the Stripe site count" are deleted; add the three new installation columns and the plan-remainder table.
- **§10 Settings UI:** the plan line has four states: billing store ("Pro, billed by Shopify" + "Change plan in Shopify"), covered by another store, covered by Stripe but writes locked ("Move your plan to Shopify"), no plan ("Choose a plan in Shopify").
- **§3 Billing, "Uninstalling ends the Shopify plan":** becomes "after an uninstall the account keeps its plan until the end of the billed cycle" (D4).
- **Open decision 2:** superseded by this document, including its trial (D11: none). **Open decision 3:** superseded by D2. The ledger's Option A ruling and the "Shopify-paid site gets Starter limits on a Pro account" note are closed by D8.
- **Plan 11** Global Constraint "Billing goes through Shopify" keeps its second half (writes need a Shopify-billed plan or beta); Review Focus 6's "a store's Shopify plan never makes another site of the account paid" is reversed.

## 7. App Store and listing impact

- **Pricing section (4.2.1: "accurate and complete pricing information"):** three plans, monthly and yearly prices, no free trial, and for each plan the site count and articles per site. State plainly: "One plan covers your whole HUI account: this store and your other sites, up to the plan's site count", and "AI work runs on your own AI provider key; your provider bills that usage separately" (already required by the connector spec).
- No prices in screenshots, icon or description text (4.2.2, 4.2.3). The Agency "+$19 per extra site" line must **not** appear in the listing: it is not sold through Shopify.
- **Reviewer path:** the test store picks any plan for free ("free for partners and developers"; there is no trial, D11); the screencast shows Choose plan → back in HUI with the plan active → change plan.
- **1.2.3 (upgrade and downgrade without support):** met by Shopify's hosted plan page, linked from Settings, the link page and the billing page.

## 8. Partner Dashboard setup (Edmond)

App "HUI" (id `460680069121`) → Distribution / App Store listing → Pricing details → Shopify App Pricing. Create exactly:

| Plan name | Handle | Visibility | Monthly | Yearly | Free trial | Free for partners and developers | Welcome link |
|---|---|---|---|---|---|---|---|
| Starter | `starter` | Public | $49 | $490 | 0 days (none) | Yes | `https://huiformula.com/api/shopify/billing/return` |
| Pro | `pro` | Public | $129 | $1,290 | 0 days (none) | Yes | `https://huiformula.com/api/shopify/billing/return` |
| Agency | `agency` | Public | $279 | $2,790 | 0 days (none) | Yes | `https://huiformula.com/api/shopify/billing/return` |
| Internal | `internal` | Private (stores Edmond names) | $0 | – | none | – | `https://huiformula.com/api/shopify/billing/return` |

Steps:
1. For each public plan choose "monthly with a yearly discount"; enter the yearly price above (2 months free); default billing frequency **Yearly** (matches the website's annual-first toggle); currency USD.
2. Plan descriptions / feature lines (copy from `shopifyListingPlans()`): Starter "1 site, 8 articles per site per month"; Pro "5 sites, 20 articles per site per month"; Agency "10 sites, 30 articles per site per month" (the same numbers as `plans.ts` and the listing draft `docs/shopify/app-store-listing.md`). Add to each: "Covers your whole HUI account. AI usage is billed by your own AI provider."
3. No usage charges and **no free trial (trial days = 0)** on any plan. A refund within 14 days is issued by hand from the Partner Dashboard.
4. Check the handle Shopify shows for each plan after saving. If it differs from the table (for example a generated suffix), tell the builder before the code ships: the handle map is one constant.
5. Confirm `SHOPIFY_APP_HANDLE` in Vercel and Trigger.dev matches the app handle in the plan page URL.
6. On the development store open `https://admin.shopify.com/store/<store>/charges/<app handle>/pricing_plans`, choose Pro, and confirm HUI's billing page says "Pro, billed by Shopify in <store>" with 5 sites. Change to Starter and to Agency; cancel; compare every price with `https://huiformula.com/pricing`.
7. Assign the private `internal` plan to Snack Plushies' store when it is installed.

## 9. Delivery and success criteria

Delivered by plan 11b, deploy order migration → worker → web, before any public plan is saved in the Partner Dashboard (until then every store's answer is "none" and nothing changes for anyone).

Done when, on the development store: buying Pro makes the account Pro with 5 sites; a second linked store needs no plan; a WordPress site added to the same account runs on that plan; Agency refuses an eleventh site with the D6 message; a downgrade pauses the newest sites and an upgrade resumes them; uninstalling the billing store leaves the plan in place until the end of the billed cycle and then drops it; the website's billing page offers no Stripe checkout to that account, and no link in the signed-in app leads a Shopify-route account to `/pricing`; a Stripe-only account cannot apply to a store until its plan is moved; and `pnpm test` is green.
