# HUI on the Shopify App Store: listing draft, reviewer material, requirements check

Plan 11, Task 16. Drafted 2026-12-16. **Draft only: nothing has been submitted.** Edmond picks
the wording, pastes it into the Partner Dashboard and presses Submit.

App: public app "HUI", handle `hui-formula`, Dev Dashboard app 460680069121, Partner org 5401113.
Configuration: `shopify/shopify.app.toml` (non-embedded, scopes `write_products,write_content,write_files`,
webhooks API version `2026-10`).

Markers: **[confirm]** = depends on a decision or design not settled yet (mostly the plan-sync design
`docs/superpowers/specs/2026-12-16-shopify-plan-sync-design.md`, second revision: HUI defines the plans and
creates each Shopify charge through the Billing API; nothing is configured as Shopify App Pricing).
**[Edmond]** = a choice or a step only Edmond can take.

Open decisions from the spec (`docs/superpowers/specs/2026-12-15-shopify-connector-design.md`)
and the default this draft follows:

| # | Decision | Used here |
| --- | --- | --- |
| 1 | Standalone or embedded | Recommended default: **standalone**. Risk noted under 2.2.2 below. |
| 2 | Shopify plans and prices | **Overridden by Edmond on 2026-12-16:** Starter / Pro / Agency at website prices (see Pricing), defined only in HUI (`src/lib/billing/plans.ts`) and charged through Shopify's Billing API (manual pricing), not typed in as Shopify App Pricing plans. Trial: **none**, decided by Edmond on 2026-12-16 (same terms as the website; refunds by hand from the Partner Dashboard). |
| 3 | Stores of accounts already paying through Stripe | Superseded by the rule "a plan paid through a store is the account's plan"; a card-billed account moves its plan to Shopify before HUI writes to its store (plan-sync design D2). |
| 4 | Reviewer test account and AI key | Recommended default: dedicated test account carrying an AI key paid by HUI with a low monthly cap. Note: the code already gives a paying account with no key HUI's free house model (see Pricing), so the key is a safety margin, not a necessity. |
| 6 | Listing name | Recommended default: **"HUI: SEO Fixes & Blog Posts"** (27 characters), configuration name stays "HUI" (shares the word, 4.1.1). |
| 7 | Unused custom-distribution app 460675612673 | Recommended default: delete after the development-store test (Edmond action below). |

---

## Part 1. Requirements check (Step 1)

Source: <https://shopify.dev/docs/apps/launch/shopify-app-store/app-store-requirements>, read
2026-12-16. Live facts confirmed on the development store today are marked "live".
Shopify's AI self-review (Shopify AI Toolkit) was **not** run in this pass: Edmond should run it once
before Submit (actions list).

Legend: **PASS** / **FIX** (code change needed, file:line) / **RISK** (no rule broken on paper, reviewer may object) / **EDMOND** (dashboard or account action).

### Section 1. Policy

| Req | Status | Finding |
| --- | --- | --- |
| 1.1.2 Use Shopify checkout | PASS | HUI touches no checkout. |
| 1.1.4 Factual information only | PASS | No fake reviews or purchase pop-ups. |
| 1.1.12 Web-based | PASS | Web app only. |
| 1.1.13 Product information | PASS | HUI edits only the store's own products, collections, pages and blog posts. |
| 1.1.14 No agency or developer matching | PASS in app, RISK on site | The app does not match merchants with agencies. The public `/pricing` page shows the done-for-you service (`src/components/pricing/plan-grid.tsx:150`); a merchant reaches it only through the Stripe links in the 1.2 row. Keep agencies and done-for-you out of the listing (done in Part 2). |
| 1.2 / 1.2.1 Bill through Shopify | **FIX** (plan 11b) | Decided 2026-12-16: store billing goes through Shopify's **Billing API** (1.2.1 allows "Shopify App Pricing or the Shopify Billing API"): HUI creates the charge from its own plan list and the merchant approves it on Shopify's page. Today's code still reads a Shopify App Pricing plan and links to Shopify's hosted plan page; plan 11b replaces both. Meanwhile a merchant who arrived from Shopify can still reach Stripe checkout: <br>• `src/components/billing/overview.tsx:113` "Choose a plan" → `/pricing` (Stripe Checkout), reached from the sidebar "Billing" link `src/components/app/app-sidebar.tsx:74`; <br>• `src/components/dashboard/add-site-form.tsx:21` "Choose a plan" and `:30` "Upgrade to add more" → `/dashboard/billing`; <br>• `src/components/report/report-view.tsx:163` "See what is coming" → `/pricing` (an unpaid site's audit report, `audit-content.tsx:30` passes `fixesHref = null`); <br>• `src/components/audit-progress.tsx:201` "See plans" → `/pricing` on a skipped audit. <br>Under the new rule (a store plan is the account's plan), an account whose plan comes from Shopify, or that has a Shopify-linked site and no Stripe plan, is sent to HUI's own plan picker, which creates a Shopify charge and never opens Stripe Checkout (plan-sync design D10, plan 11b Tasks 9 and 14). |
| 1.2.2 Implement billing correctly | FIX (plan 11b) / EDMOND | After plan 11b: plan state is read from the Admin API with the store's token, never from a URL or payload. Edmond confirms on the dev store: accept, decline, and a new approval after reinstall. |
| 1.2.3 Plan changes without support | FIX (plan 11b) | "Change plan" and "Cancel plan" on HUI's Billing page; each change is a new charge the merchant approves in Shopify. No support contact, no reinstall. |
| 1.3 Reviews | PASS | HUI never asks for reviews. |

### Section 2. Functionality, installation

| Req | Status | Finding |
| --- | --- | --- |
| 2.1.1 / 2.1.2 No blocking errors | EDMOND | Walk the reviewer steps (Part 3) from a clean browser on submission day. A store with no products gives an empty review queue: say so in the instructions (done). |
| 2.1.3 Has a UI | PASS | Dashboard, review queue, articles, settings. |
| 2.1.4 Data in sync | PASS | Each applied change is read back from Shopify; a different value is reported (`platform-copy.ts` `differentMessage`). |
| 2.2.1 Uses Shopify APIs | PASS | Admin GraphQL. |
| 2.2.2 Consistent embedded experience | **RISK** (spec Open decision 1) | HUI is standalone (`embedded = false`). The rule says off-platform features should be integrated in Shopify admin. Shopify still lists non-embedded apps, but a reviewer may ask for an in-admin page. Fallback per spec: the one-page embedded home, planned as its own task; stop and tell Edmond if review asks. |
| 2.2.3 App Bridge | N/A | Not embedded. |
| 2.2.4 GraphQL Admin API only | PASS | The only Admin API endpoint is `.../admin/api/2026-10/graphql.json` (`src/lib/connectors/shopify-client.ts:177`); no REST calls. |
| 2.3.1 Install from a Shopify surface, no shop domain typed | PASS | The App URL is `/api/shopify/install`; the Connection card has no store address field (`connection-card.tsx:30` points to the App Store). |
| 2.3.2 Authenticate immediately | PASS (live) | `src/app/api/shopify/install/route.ts`: after the HMAC/timestamp check, any store without a working token goes straight to Shopify's authorize page; no HUI page first. Live: install shows the permission screen. |
| 2.3.3 Redirect to app UI | PASS (live) | Callback stores the grant and redirects to `/shopify/link` (`callback/route.ts`); signed-out users go through HUI's sign-in and back. Live: lands on the link page. |
| 2.3.4 OAuth after reinstall | PASS (live) | Uninstall wipes tokens (`markUninstalled`), so the next install has no working token and re-runs OAuth. Live: reinstall re-ran OAuth. |

### Section 3. Security

| Req | Status | Finding |
| --- | --- | --- |
| 3.1.1 Valid TLS | PASS | `huiformula.com`: Let's Encrypt certificate valid to 2027-03-14 (auto-renewed by Vercel); HSTS `max-age=63072000; includeSubDomains` (checked with curl/openssl 2026-12-16). |
| 3.1.2 Expiring offline tokens | PASS (live) | Code exchange sends `expiring: "1"` and stores the refresh token (`src/lib/connectors/shopify-oauth.ts:235-264`); the worker refreshes. Live: Shopify's check passes. |
| 3.2 Minimal scopes | PASS | `write_products` (product and collection SEO fields, descriptions, image alt), `write_content` (pages, blogs, blog posts: SEO fields, body, publishing articles), `write_files` (alt text on product media files via `fileUpdate`, `src/lib/connectors/shopify.ts:761`). No customer, order or checkout scopes. Write scopes imply read. Justification text for the form: "HUI edits SEO titles, meta descriptions, body text and image alt text on products, collections, pages and blog posts, and publishes blog posts the merchant approves. write_files is needed to set alt text on product images. HUI reads no customer or order data." |
| Clickjacking (`frame-ancestors`) | PASS | `next.config.ts` sends `frame-ancestors 'none'` and `X-Frame-Options: DENY` on every route (live headers confirmed). Correct for a non-embedded app. If decision 1 ever flips to embedded, the embedded page must send `frame-ancestors https://<shop>.myshopify.com https://admin.shopify.com` instead. |
| Compliance webhooks | PASS | `src/app/api/shopify/webhooks/route.ts`: HMAC over the raw body checked first → 401 `invalid_signature` (live: an unsigned POST got **401** today); valid delivery → 200 `{received:true}` for all three topics (`customers/data_request` and `customers/redact` answer handled, HUI keeps no customer data; `shop/redact` deletes HUI's rows for the store). Handler failure → 500 so Shopify retries. Topics declared in `shopify.app.toml` (`compliance_topics`). |
| API version not deprecated within 90 days | PASS | Admin API and webhooks on `2026-10` (`shopify-client.ts:17`, `shopify.app.toml`); a stable version is supported for at least 12 months from release, so into autumn 2027. The Partner API call uses the same version string (`shopify-billing.ts:96`). Re-check before 2027-07: the `collectionUpdate` argument change in `2027-01` is already handled by using metafields (spec decision 12). |
| IP allowlist | **EDMOND** | Shopify flags "Enforced IP restrictions: Missing" today; enforcement planned before Jan 15, 2027. Turn enforcement on and re-run "Test against recent traffic" before Submit (spec success criteria). |

### Section 4. Listing

| Req | Status | Finding |
| --- | --- | --- |
| 4.1.1 Names similar | PASS | Listing "HUI: SEO Fixes & Blog Posts" vs configuration "HUI". Shopify's best-practice page prefers identical names; [Edmond] may rename the configuration to match (`shopify.app.toml` `name`, then `shopify app deploy`). |
| 4.1.2 Unique name | RISK | "HUI" alone may read as generic; the suffix addresses it. Search the App Store for "HUI" before Submit. |
| 4.2.x Pricing only in pricing section | PASS in draft | No prices in intro, details, features, images or icon. |
| 4.3.1 Online Store required | **EDMOND** | HUI reads the public storefront and publishes blog posts, both need the Online Store channel: tick "Merchant must have online store". |
| 4.3.2 Languages | PASS | English only (the UI is English; HUI can write articles in other languages, which is not a UI language). |
| 4.3.3-4.3.7 No stats, guarantees, testimonials | PASS in draft | Nothing from the Snack Plushies case study; no numbers outside pricing. |
| 4.3.8 Geography | PASS | None. |
| 4.4.3 No Shopify branding | PASS in draft | Media list forbids Shopify logos. |
| 4.5.3 Screencast | EDMOND | Shot list in Part 4. |
| 4.5.4 / 4.5.5 Test credentials, no 2FA, kept working | EDMOND | Placeholders in Part 3. HUI accounts have no 2FA; the account's email must already be verified. |
| 4.5.6 Emergency developer contact | EDMOND | Partner Dashboard. |

### Not a requirement, worth fixing before review

- `src/components/home/how-it-works.tsx:31` says "WordPress first, with more platforms to follow". A reviewer who opens huiformula.com sees a site that doesn't mention Shopify publishing. Suggest: "Posts the approved articles to your WordPress site or Shopify blog."

---

## Part 2. Listing draft (Step 2)

Field limits from Shopify's best-practice page: name 30 characters, introduction 100, app details 500,
each feature 80, up to 5 search terms.

### App name (27/30)

HUI: SEO Fixes & Blog Posts

Alternatives for Edmond: "HUI: SEO Fixes You Approve" (26), "HUI SEO: Fixes and Articles" (27).

### App card subtitle

SEO fixes you approve, and blog posts in your own words

### App introduction (97/100)

Find what keeps your store out of Google, fix it with your approval, post articles in your voice.

### App details (444/500)

HUI checks your store every day for what keeps pages out of Google: weak SEO titles and meta descriptions, images without alt text, broken links, thin sections. It proposes each fix with the old and new text side by side and changes your store only after you approve it. Any fix can be undone. HUI also interviews you about your business and writes blog posts from your answers. Approved posts go to your blog, hidden or published, your choice.

### Feature list (each ≤80)

1. SEO titles and meta descriptions for products, collections, pages and posts
2. Image alt text, broken link fixes, internal links and section rewrites
3. Nothing changes in your store until you approve it; undo any fix
4. Blog posts written from a short interview with you, saved hidden or published
5. Daily store check, with your Google Search Console data if you connect it

### Category and tags

- Primary category: **Store design → Site optimization**, tag **SEO**.
- Secondary category: **Store design → Content**, tag **Blogs**.
- Structured features: pick only what HUI does (meta tags, alt text, broken links, blog content). [Edmond] in the form.

### Search terms (up to 5)

SEO; meta description; alt text; blog writer; broken links

### Integrations (up to 6)

Google Search Console; OpenAI; Anthropic Claude; Google Gemini. [Edmond] decide whether to name AI providers.

### Languages

English.

### Pricing section (display text; charges come from HUI through the Billing API)

Rule from Edmond (2026-12-16): the same three plans as the website at the same prices; annual = 2 months
free; a plan bought in a store is the HUI account's plan and covers that many sites of any kind.
Limits checked against `src/lib/billing/plans.ts` and `docs/strategy/2026-12-13-pricing-and-gtm.md`.
This section is typed by hand and creates no charge; it must show the same numbers as `PLANS` (4.2.1), so edit it the day a price changes.
A reviewer's development store is charged with a test charge automatically (never billed); there is no "free for partners" switch with manual pricing.

**Starter** — USD 49 per month, or USD 490 per year (2 months free)
- 1 site
- Up to 8 articles per site each month
- Daily checks, fixes you approve, undo, article publishing to your blog

**Pro** — USD 129 per month, or USD 1,290 per year (2 months free)
- 5 sites
- Up to 20 articles per site each month
- Everything in Starter

**Agency** — USD 279 per month, or USD 2,790 per year (2 months free)
- 10 sites
- Up to 30 articles per site each month
- Everything in Pro

Shared text for every plan (the "additional charges" field):

> Your plan covers that many sites in your HUI account: this store and any other websites you add.
> AI work runs on your own AI provider key; your provider bills that usage. HUI adds no markup.
> Until you add a key, HUI runs your AI work on its own free AI model, up to a monthly limit, at no extra charge.

Notes for Edmond, not for the listing:
- **Free trial:** none (Edmond, 2026-12-16). Same terms as the website: no trial; a refund within 14 days is issued by hand from the Partner Dashboard. Do not word it as a guarantee in the listing. HUI sends no trial days with the charge.
- **Agency capped at 10 sites through Shopify:** on Stripe, Agency has no ceiling (+USD 19 per extra site). Through Shopify it is 10, with no usage charge (plan-sync design D6). Do not mention the extra-site price in the listing.
- **"Sites of any kind":** true once plan 11b ships (one plan per account). Do not submit the listing with this line before then.
- **Plan name "Agency" [Edmond]:** a plan name is not agency matching (1.1.14), but a reviewer reading "Agency" next to the website's done-for-you offer may ask. Keep it to match the website, or rename on Shopify only.
- **House model wording:** `src/lib/ai/credentials.ts:197-230`: an account with no key of its own and a paid plan (Stripe, beta, or any store with an active Shopify plan) runs on HUI's free Google model, capped per account per month (`HUI_HOUSE_MONTHLY_TOKEN_CAP`, default 1,000,000 tokens). The listing gives no number because the cap is a setting. In-app copy: "Your AI work is running on HUI's free AI model. For best results, add your own AI key…" (`src/components/app/house-key-notice.tsx`).

### URLs and contact

- Privacy policy: https://huiformula.com/privacy (mentions the Shopify connection and the 48-hour `shop/redact` deletion)
- Terms: https://huiformula.com/terms
- Support email: hello@huiformula.com
- Website: https://huiformula.com
- Demo store URL: [Edmond] optional, a development-store page showing an article HUI published.

---

## Part 3. Reviewer material (Step 4)

### Test account

- HUI sign-in page: https://huiformula.com/sign-in
- Email: `[TEST ACCOUNT EMAIL — Edmond fills in]`
- Password: `[TEST ACCOUNT PASSWORD — Edmond fills in in the Partner Dashboard only; never in this repo]`
- Requirements: email already verified; no 2FA (HUI has none); signs in with email and password, not Google; carries an AI key paid by HUI with a low monthly cap (spec decision 4); must keep working after publication.

### Testing instructions (paste into the submission form)

HUI is a standalone web app: after install it opens at huiformula.com, not inside Shopify admin.
For the review queue to have something to fix, the development store needs a few products with images,
a page and a blog post (Shopify's sample data is enough).

1. **Install.** Install HUI on your development store. Shopify shows the permissions HUI asks for; click Install.
2. **Sign in.** Shopify sends you to HUI's sign-in page. Sign in with the test account above (email and password; do not use "Continue with Google").
3. **Link the store.** On "Connect your Shopify store", choose "Add <your store> to HUI" under "Connect it to", then click **Connect this store**.
4. **Choose the plan.** HUI shows "Last step: choose your HUI plan." Click **Choose a plan**, pick **Starter** in HUI, then approve the charge on the Shopify page that opens (on a development store it is a test charge and nothing is billed). Shopify returns you to HUI; the Billing page shows the plan as billed through Shopify.
5. **Save the storefront password.** Development stores are password-protected, so HUI can't read the storefront yet. In Shopify admin open Online Store → Preferences and copy the storefront password. In HUI, Settings → Connection → **Storefront password**, paste it and click **Save password**.
6. **Run the check.** Open the **Daily loop** tab and click **Run now**. The check reads the storefront and takes a few minutes; proposals then appear in the **Review queue** tab.
7. **Approve a fix.** In the Review queue, open an SEO title or meta description proposal for a product and click **Approve this version**. HUI says "Approved. HUI is applying it to your site." and the item shows as applied.
8. **See it in Shopify admin.** Open that product in Shopify admin → Search engine listing: the new title or description is there.
9. **Undo.** Back in the Review queue, click **Undo** on the applied item. Reload the product in Shopify admin: the earlier value is back.
10. **Publish an article.** Open the **Articles** tab, click **Write article** on a topic, and wait for the draft (a few minutes). Open it and click **Approve**. By default HUI saves it as a hidden blog post; in Shopify admin, Content → Blog posts, it appears as hidden. (To publish straight away, set Settings → Writing → "When you approve an article" to "Publish right away" before approving.)
11. **Unpublish.** On the published article in HUI, click **Unpublish**. HUI hides the post in Shopify; it never deletes it.
12. **Uninstall.** In Shopify admin → Settings → Apps, uninstall HUI. Within a minute HUI's Settings shows the store as disconnected and HUI stops working on it.

Nothing is changed in the store without an approval: automatic fixes are off by default.
Questions: hello@huiformula.com.

[confirm on a dry run before submission] step 3's option label when the account has no matching site; how long step 6 takes on a sample-data store; the exact place the "Write article" button sits on the Articles tab.

### Screencast shot list (English, same steps, development store)

Record at 1600×900 or larger, no personal data, the test account only. Target 3–5 minutes.

1. Shopify admin of the dev store → install HUI → permission screen → Install.
2. HUI sign-in with the test account (password field blurred or typed off-screen).
3. Link page → "Connect this store".
4. "Choose a plan" → HUI's plan picker → Starter → Shopify's charge approval page → approve → back in HUI showing "billed through Shopify"; then "Change plan" to show an upgrade (1.2.3).
5. Online Store → Preferences (copy password, blurred) → HUI Settings → Save password.
6. Daily loop → Run now → (cut) → Review queue with proposals.
7. Approve one product SEO title → applied.
8. Shopify admin product page → Search engine listing shows the new title.
9. HUI → Undo → Shopify admin shows the old title.
10. Articles → Write article → (cut) → Approve → Shopify admin Blog posts shows it hidden → publish (or "Publish right away") → Unpublish in HUI → hidden in Shopify.
11. Shopify admin → uninstall → HUI Settings shows disconnected.

---

## Part 4. Media for Edmond (Step 3)

**Icon:** 1200×1200 px, PNG or JPEG, square (Shopify rounds the corners). HUI mark only: no text, no screenshot, no Shopify logo, no price.

**Feature media:** either a 1600×900 image with one focal point (e.g. the review queue with one proposal open, old and new text side by side), or a 2–3 minute video in which screen recording is at most a quarter of the running time. Alt text required. No prices, numbers, guarantees or testimonials in the image.

**Screenshots:** 3–6, each 1600×900, desktop, real UI on the development store, browser chrome cropped, no personal data, each one different.

| # | Shot | Alt text draft |
| --- | --- | --- |
| 1 | Review queue with an SEO title proposal open: old and new text, Approve button | HUI's review queue showing a proposed SEO title for a product next to the current one |
| 2 | An applied fix with the Undo button | An applied meta description change in HUI with an Undo button |
| 3 | Settings → Connection for a Shopify store: status, plan billed by Shopify, one-click fixes grouped by Products, Collections, Pages, Blog posts | HUI's Shopify connection settings listing the fixes it can apply to products, collections, pages and blog posts |
| 4 | Article interview in progress | HUI interviewing a store owner before writing a blog post |
| 5 | A finished article draft ready to approve, with the Blog picker | A blog post draft in HUI ready for approval, with the target blog selected |
| 6 | Site overview / daily loop with today's check | HUI's daily check of a store with the latest results |

Avoid in every image: the Snack Plushies store, its numbers, any ranking or traffic figure, the pricing page, the done-for-you offer.

---

## Part 5. Edmond actions before Submit

1. Run Shopify's AI self-review (Shopify AI Toolkit: "Review my app against the Shopify App Store requirements") and add its findings to Part 1.
2. The 1.2 fix is decided (plan-sync design D10, D12) and ships with plan 11b: do not submit before it is deployed.
3. Set the app's pricing method to **Manual pricing (legacy)** (listing → Pricing details → Manage → Settings → Pricing method) and do not create Shopify App Pricing plans. Type the Pricing section above into the listing as display text; no free trial. Your own live stores stay on the beta list (no charge).
4. Create the test account (verified email, password sign-in, capped AI key); put the credentials only in the submission form; check it from a clean browser on submission day; note in the runbook that it must keep working after publication.
5. Turn on IP allowlist enforcement and re-test against recent traffic.
6. Set the emergency developer contact and the app submission email; add `noreply@shopify.com` to allowed senders; confirm the registration fee is paid and public distribution is active.
7. Tick "Merchant must have online store".
8. Pick the listing name (and whether to rename the configuration to match), the subtitle, and the integrations to name.
9. Make the icon, feature image or video, 3–6 screenshots and the screencast (Part 4, Part 3).
10. Optional: update `how-it-works.tsx:31` to mention Shopify publishing.
11. Delete the unused custom-distribution app 460675612673 (spec decision 7).
12. On the review page, clear every automated check, then Submit. Only one app may be in review at a time; don't resubmit with known issues.
