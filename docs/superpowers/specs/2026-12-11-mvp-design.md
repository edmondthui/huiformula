# HUI MVP — Design

**HUI** (pronounced "huey") · production domain **huiformula.com** (for now)

2026-12-11 · Approved in brainstorm with Edmond · Benchmark and long-term goal: [`GOAL.md`](../../../GOAL.md)

## Intent

Build a self-serve SaaS that runs two proven Claude Code SEO skills as a cloud product for paying customers, and adds AI article writing on top:

- **`seo-audit`** (AgriciDaniel/claude-seo, MIT) is a full-site audit. It produces a 0–100 SEO health score and a prioritized action plan.
- **`seo-god`** (AKCodez/seo-god, MIT) is a daily agentic loop. It re-checks the site, diffs against the last run, fixes regressions first, then quick wins, then content gaps. It also pulls Search Console data.

Customers sign up, connect their website, and paste in an API key for **any AI provider they choose**. The platform then runs by itself on their key. Nothing changes on their live site until they approve it, unless they turn on automatic mode.

The long-term target is to match and outgrow the benchmark business in `GOAL.md`: 500+ subscribers, ~68% margin, 150+ languages, multiple CMS integrations. This MVP is the first slice of that.

### Why this shape
- **Customers bring their own key (BYOK)**, so AI costs sit with the customer and our margin stays high. The listing named BYOK as a growth lever.
- **Approval comes first** so customers can trust the product, and the daily approval habit is a retention hook. The benchmark loses mid-teens % of customers a month.
- **WordPress comes first** because it runs roughly 40% of the web. One integration done well beats four done badly.

## Goals (MVP)

1. A customer can go from signup to a completed audit of their WordPress site in one sitting, using their own AI key.
2. A daily loop runs unattended for every active site and fills the approval queue with fixes and article drafts.
3. Approved items are applied to the live WordPress site. Every applied change can be rolled back.
4. Subscription billing is enforced by site count.

## Non-goals (post-MVP, in rough priority order)

1. AI visibility tracking (is the site cited by ChatGPT, Perplexity or Gemini?). This comes first after launch.
2. Shopify, Wix and Webflow integrations.
3. Paid keyword data (DataForSEO etc.). It could later be added as another bring-your-own-key option.
4. Local SEO, maps and GBP; a done-for-you tier; team accounts and agency client workspaces; white-label reports.
5. Lifecycle and email marketing campaigns. These are marketing work, not product work.
6. Screenshots and visual/mobile rendering checks (Playwright), backlink analysis, topic clustering.

## Anti-goals (failure even if it "works")

- **A change goes live on a customer site without approval** while that change type's auto switch is off.
- **Unexpected spend on the customer's AI key:** an unbounded agent loop, retries that multiply calls, or a run that costs far more than its estimate.
- **Fabricated data:** a missing metric shown as zero, invented rankings, or a guessed score passed off as measured. This rule is carried over from seo-god.
- **Content that gets customers penalized:** scaled thin or AI-spam articles, false claims, keyword stuffing. Google's "scaled content abuse" policy is the bar.
- **Leaking a customer's AI key, WordPress credentials or Google tokens** in logs, error messages or the UI.
- **SEO ethics violations:** no bought links, no fake reviews, no auto-posting to social or forums. This is carried over from seo-god.

## Constraints

- **License:** both source skills are MIT. Keep their copyright and permission notices in a `THIRD_PARTY_NOTICES.md`. We *reimplement* their logic rather than copy the files wholesale, but treat the reimplementation as derived and keep the attribution anyway.
- **No Google SERP scraping**, anywhere. Ranking data comes only from Search Console.
- **Google Search Console OAuth** needs the `webmasters.readonly` scope. Google classifies it as sensitive, so the app needs Google's OAuth verification before it works for the public. That review takes weeks. **Submit on day one of the build.** Until approval, GSC works only for listed test users, and the product must work fully without GSC.
- **Customer AI keys are customer money.** Every run has a token budget, checked before the first AI call (see "Spend control").

## Approaches considered

| | Approach | Trade-off | Decision |
|---|---|---|---|
| **A** | One TypeScript app (Next.js on Vercel, Postgres, Trigger.dev background jobs, Vercel AI SDK for multi-provider AI, Stripe). Skills rebuilt as **deterministic workflows**: our code crawls and checks, the AI is only called for judgment steps, and every call returns structured output. | We rewrite the skills' logic in TS rather than reuse their Python scripts. In return, cost per run is predictable on the customer's key, runtime is bounded, and the approval gate can't be bypassed. | **Chosen** |
| B | Python backend (LiteLLM, job queue) reusing seo-audit's Python scripts, plus a separate Next.js frontend. | Two codebases and two deploys. The reusable code is small, because most of seo-audit is prompt instructions. | Rejected |
| C | Run a multi-provider open-source coding agent in a sandbox per job and feed it the skills nearly verbatim. | Fastest to parity. But the agent picks its own number of steps, so cost and runtime on the customer's key vary widely, the approval gate is hard to enforce, and quality varies by model. This breaks both "any AI" and "nothing changes without approval". | Rejected |

**Why A:** BYOK only works if a run's cost is predictable, and fixed workflows make it predictable. The user already has Vercel, Trigger.dev and Stripe connected.

## Decisions made in the brainstorm (by Edmond)

- Build from scratch. Do not acquire the listed business.
- Self-serve SaaS, not an operator-run service.
- Customers bring their own AI keys, from any provider.
- Approval queue by default, with the customer able to switch to automatic.
- Scope as listed in Goals / Non-goals.
- Pricing shape: flat monthly fee by number of sites, in three tiers (example: 1 / 5 / 25 sites), with discounted annual plans.
- Approach A.
- Product name **HUI** (pronounced "huey"), on **huiformula.com** for now. It must not be marketed as "SEO God", which is the third-party skill's name.
- **Any website can be audited**, WordPress or not. Only WordPress sites get one-click apply in the MVP.
- **Free-preview audits run on a cheap model HUI pays for**, so a prospect needs no AI key to try the product. Everything after the preview runs on the customer's own key.

## Design

### 1. Accounts and billing
- Email and password plus Google sign-in. One user per account in the MVP; teams are a non-goal.
- Stripe Checkout and the Customer Portal. Three products (Starter, Pro, Agency), each with a monthly and an annual price. **Price amounts are Edmond's to set** in Stripe. The app reads the plan from Stripe and enforces only the **site limit** (1 / 5 / 25).
- Downgrading below the current site count pauses the extra sites. It does not delete them.
- **Free preview (the acquisition hook):** anyone can enter a URL and get **one free audit per domain**, with no AI key needed. It runs on a cheap model HUI pays for (for example Gemini Flash-class or a free OpenRouter model; the builder picks and lists it in config). Guards against abuse *(builder's call)*:
  - an email-verified account;
  - one free audit per domain and per account;
  - a cap of **25 pages** on the free audit;
  - a rate limit per IP;
  - a **global daily spend cap** on the platform key. When the cap is hit, new free audits wait in a queue ("we'll email you").

  Avoid free tiers that train on submitted data, or state it in the privacy policy.
- The full report is visible on the free preview. **Applying fixes, daily runs, articles and re-audits need a subscription and the customer's own AI key.** *(Builder's call; Edmond to confirm. The alternative is letting free users apply their top 5 quick wins once.)*

### 2. AI providers (BYOK)
- **Supported in MVP:** Anthropic, Google (Gemini) and OpenAI natively, plus a **generic OpenAI-compatible endpoint** (base URL + key + model name). The generic endpoint covers OpenRouter, Groq, Together, local servers and so on. That is how "any AI" is delivered.
- When a key is saved, a cheap test call validates it. Keys are stored encrypted (AES-256-GCM under a server master key held in env or KMS). The UI only ever shows the last 4 characters.
- The customer picks a model per account, with an optional separate "writer" model for articles.
- **Tested-models list:** a curated list of models we have checked against our structured-output prompts. Picking an untested model shows a warning that quality and reliability may suffer. The app must still handle structured-output failures gracefully (retry once, then mark the step as failed in the report; never fabricate).

### 3. Spend control (non-negotiable)
- Every job type has a **per-run token budget** set by the platform, with sensible defaults. A customer may lower it.
- Before a run starts, the app estimates its tokens (pages × per-step estimates) and shows the estimate on manual runs.
- The run tracks tokens as it goes. When it hits the budget it stops, and the report says what was not covered.
- An optional **monthly token cap per account**, set by the customer.
- Token usage is logged per run and per step, and shown in the UI. We can't see the customer's bill, so we label usage as tokens with an *estimated* cost from a model price table.

### 4. Site connection
- A site is added by **URL alone**, which is enough to audit it. Connecting WordPress is optional and unlocks one-click apply and article publishing.
- **Non-WordPress sites** get the full audit, the daily loop and GSC. Every change item is shown in **manual mode**: "copy this value and paste it in your CMS", with a "mark as done" button that the next crawl verifies. Articles are delivered as copyable HTML or Markdown. When we detect Shopify, Wix or Webflow, we show a "one-click coming soon" note, which also tells us demand.

#### WordPress
- The customer enters the site URL and a **WordPress Application Password** (built into WordPress since 5.6). We use the WP REST API for posts, pages, media and categories.
- **Companion plugin (required for meta edits):** the REST API can't write SEO titles or meta descriptions stored by Yoast, Rank Math or AIOSEO. We ship a small open-source WordPress plugin that:
  - adds authenticated endpoints to read and write SEO title, meta description, canonical, and robots noindex for a post or page, and writes through to whichever SEO plugin is active (falling back to our own meta and a `wp_head` output when none is);
  - reports the WordPress version and active SEO plugin, for diagnostics.
- Without the plugin, the product still audits and publishes articles. Meta-type fixes are then shown as "manual: copy this" instead of one-click apply.
- On connect we verify credentials and capabilities, detect the plugin, and do a test read.

### 5. Crawler (shared by audit and daily loop)
- Runs in Trigger.dev tasks, written in our own TypeScript with an HTML parser such as cheerio. No headless browser in the MVP.
- Respects robots.txt and caps the crawl at **100 pages per run** (the seo-audit default is 500). It allows 3 redirect hops, a 30s timeout, concurrency 5 and a 1s delay per host, all carried over from seo-audit.
- Discovers pages from the sitemap first, then internal links.
- For each page it stores the snapshot fields: URL, status, redirect chain, title, meta description, canonical, robots directives, H1–H3, word count, internal and external links, image `alt` values, JSON-LD blocks, hreflang, and a content hash.
- **Core Web Vitals:** Google PageSpeed Insights API (free, using our platform key) on the homepage plus up to 4 key pages. If PSI fails, report "not measured", never zero.

### 6. Audit (rebuilt `seo-audit`)
- **Deterministic checks (code, no AI):** broken links, redirect chains, missing or duplicate titles and metas, title and meta length, missing H1, multiple H1s, missing canonical, noindex on important pages, missing alt text, sitemap and robots.txt issues, invalid JSON-LD, thin pages (by word count), HTTPS and mixed content, llms.txt and AI-crawler access in robots.txt.
- **AI judgment steps (customer's key, structured output):**
  1. business-type detection from the homepage;
  2. content quality and E-E-A-T scoring for a sample of pages (the top N by internal link count);
  3. AI-citation readiness (answer-first structure, FAQ shape) on the same sample;
  4. prioritization: merge every finding into a Critical / High / Medium / Low action plan with effort estimates.
- **Score:** 0–100 using seo-audit's category weights: Technical 22, Content 23, On-Page 20, Schema 10, Performance 10, AI Readiness 10, Images 5. A category with no measurable data is shown as "not measured" and is left out of the weighted score, with the score marked "partial". The score is never zero-filled.
- **Output:** an in-app report with the same sections as seo-audit's `FULL-AUDIT-REPORT.md` and `ACTION-PLAN.md`. Every fixable finding also generates **proposed changes** in the approval queue (see 8). PDF export is a post-MVP nice-to-have.

### 7. Daily loop (rebuilt `seo-god` act)
- A Trigger.dev scheduled task per active site, at the customer's chosen local time (default 05:00).
- **Steps:**
  1. recrawl;
  2. diff against the previous snapshot;
  3. pull GSC data if connected (queries, pages, clicks, impressions, position; last 28 days vs the prior 28);
  4. **regression-first review**, in seo-god's order: regressions (new errors, dropped pages, lost clicks or positions) → quick wins (queries at position 4–15 with impressions; improve the matching page's title, meta or content) → content gaps (topics the site gets impressions for without a dedicated page, plus customer keywords not yet covered);
  5. queue proposed fixes;
  6. queue **at most one new article draft per day** (seo-god's rule), only when there is a gap to fill and the plan allows;
  7. write a **daily readout** (what changed, what was queued, what was not measured).
- **Score refresh** *(builder's call)*: the daily loop recomputes the deterministic-check categories every day at no AI cost. AI-judged categories (content quality, AI readiness, the content part of the business assessment) carry over from the latest full audit, and the score is marked with that audit's date. Subscribed sites get a **full audit automatically once a week**, and the customer can run one on demand (within the plan's limits). Together these feed the score trend.
- **Missed-run visibility:** if a site's last successful run is more than 48h old, the dashboard shows a warning with the reason, carried over from seo-god's self-check. Failed runs record why (bad key, WordPress unreachable, budget hit, and so on) and email the customer once.
- **Degrades instead of refusing:** with no GSC, it runs on crawl diffs only. With an invalid AI key, it runs deterministic checks only and asks for a new key.

### 8. Approval queue and auto mode
- Every proposed change is a **change item**: site, target (post or page ID + field, or "new post"), change type, current value, proposed value, reason (the finding it addresses), source run, and status (`pending` → `approved` / `rejected` → `applied` / `failed` → `rolled_back`).
- **Change types in MVP:** `meta_description`, `seo_title`, `image_alt`, `broken_link_fix` (edit or remove the link in post content), `canonical`, `content_edit` (a replacement section within a post), `new_article`.
- The UI shows a side-by-side current vs proposed view, with Approve, Edit-then-approve, Reject and bulk-approve per type.
- **Auto switches** are set per site and per change type. All are off by default. When a type is on, its items skip `pending` and are applied, then reported in the daily readout.
- **Apply safety:** before writing, re-read the live value. If it changed since the proposal was made, mark the item stale and don't apply it. Store the pre-change value on every applied item. **Rollback** restores it with one click.
- Applying is a Trigger.dev task with retries. Failures are shown with the WordPress error message.

### 9. Articles
- **Topics:** content gaps from the daily loop, audit findings, and a customer-entered keyword list. The customer can also request one directly.
- **Topic suggestions without GSC** *(builder's call)*: most customers won't have GSC at launch. So after the first audit, an AI step suggests 15–25 topics from the site's own content, business type and the gaps in existing coverage. **Suggestions only go into the topic list once the customer accepts them.** Keeping a person in that step is the guard against scaled content abuse. Onboarding asks for 3–5 seed keywords, with the suggestions pre-filled, so the article engine has work from day one.
- **Pipeline:** brief (intent, angle, outline, target query, internal-link targets from the crawl) → draft → self-review against a checklist (answer-first 40–70 word summary at the top, question-shaped FAQs, no invented statistics or quotes, no keyword stuffing, correct language) → SEO pass (title, meta, slug, internal links). Each step is a structured AI call on the customer's writer model.
- **Language:** a per-site default with a per-article override. Any language the model supports.
- Articles are published to WordPress as a **draft or published post**, per the customer's setting, in a chosen category, once approved (or automatically if `new_article` auto mode is on).
- **Plan limits:** a cap on articles per site per month by tier. The default proposal is Starter 8, Pro 20, Agency 30 per site. *Amounts are Edmond's to confirm.*
- Featured images are out of the MVP.

### 10. Google Search Console
- OAuth with `webmasters.readonly`. The customer picks the matching property (domain or URL-prefix).
- Refresh tokens are stored encrypted. Data is pulled daily into `gsc_daily` rows. Coverage gaps are shown as gaps.
- **Before Google verification is approved:** a "Connect Search Console (beta)" button that works only for allow-listed test users. Everyone else sees "coming soon", and the loop runs without GSC.

### 11. Dashboard (screens)
- **Sites list:** score, last run status, pending approvals count, missed-run warning.
- **Site overview:** score trend, latest readout, top issues, GSC summary.
- **Audit report:** sections and action plan.
- **Approvals:** the queue, filters, auto switches.
- **Articles:** list, status, editor for drafts before approval.
- **Settings:** AI keys and model, WordPress connection and plugin status, GSC, schedule time, token budgets, billing.

### 12. Data model (sketch; builder refines)
`accounts`, `users`, `subscriptions` (mirrored from Stripe), `ai_credentials` (encrypted), `sites`, `wp_connections` (encrypted), `gsc_connections` (encrypted), `runs` (type: audit / daily / article / apply; status; token usage; budget; error), `run_steps`, `page_snapshots` (per run), `findings`, `audit_reports`, `change_items`, `articles`, `gsc_daily`, `keywords`, `site_settings` (schedule time, auto switches, language, publish mode).

### 13. Onboarding (retention matters)
The first-session path is: enter URL → sign up (email verified) → free audit runs on HUI's model with a live progress view → land on the report with the top 5 quick wins highlighted → subscribe → add AI key (validated) → connect WordPress if applicable (with plugin install guidance) → the quick wins go into the approval queue and daily runs start. Connecting GSC and accepting topic suggestions are offered after that, not before.

## Success criteria for MVP

- A new customer reaches a completed audit of a real WordPress site in under 15 minutes of their time, on each of Anthropic, Gemini and OpenAI keys.
- A 100-page audit finishes in under 10 minutes, and its token use is within ±30% of the shown estimate.
- The daily loop runs unattended for 7 consecutive days on test sites, with every run either succeeding or showing a visible reason.
- With auto mode off, zero changes are applied without approval (covered by automated tests).
- Every applied change can be rolled back.
- No metric is ever shown as zero when it was not measured (covered by tests on the report builder).

## Launch prerequisites (Edmond)

- **Privacy policy and terms of service** on huiformula.com. Google OAuth verification, Stripe and the free-audit data handling all need them. These are owner-provided, possibly from a generator plus a lawyer review.
- Stripe prices for the three tiers, and article caps.
- A short demo video of the GSC flow for Google's verification review (the builder can record it).

## Left to the builder

- Auth library, Postgres host, ORM, UI component library, encryption/KMS mechanics, email provider.
- Exact prompts and structured-output schemas for each AI step, and the tested-models list.
- Default token budgets per job type and the estimation formula.
- Deterministic check thresholds (title length, thin-content word count and so on). Start from the claude-seo skill references.
- Companion plugin implementation details and WordPress.org listing (or direct zip download for the MVP).
- Test strategy. The success criteria above are the minimum.
