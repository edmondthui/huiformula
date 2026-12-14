# HUI pricing, unit economics and go-to-market

_Drafted 2026-12-13. **Approved by Edmond 2026-12-13.** Decisions: prices as in §3; pure BYOK at launch (managed-AI add-on deferred); Founding Agency offer on; Upwork profile choice still open._

## 1. Intent

Make HUI profitable with a **high LTV:CAC**. The benchmark business had 68% net margin, but churn in the mid-teens % per month and no paid acquisition left its revenue flat. HUI should win on the levers the benchmark ignored. In order of impact:

1. **Retention** (churn is the main thing that sets LTV).
2. **Expansion** (accounts that pay more as they grow).
3. **Cheap acquisition** (the free audit, agency outbound, Upwork, content).

**Primary buyer: agencies and freelancers** who run many client sites. **Secondary: solo owners** (bloggers, Shopify and WordPress stores), served self-serve.

### Goals
- Blended LTV:CAC ≥ 5:1, CAC payback < 6 months.
- Monthly logo churn: ≤ 3% for agencies, ≤ 7% for solo owners (the benchmark was about 15%).
- Net revenue retention (NRR) > 100% on Agency, which comes from adding sites.
- ≥ 40% of revenue on annual plans (the benchmark had 45% of subscribers on annual).

### Non-goals (for now)
- Enterprise or sales-led contracts.
- Reselling AI tokens. HUI stays BYOK (see open question Q2).

### Anti-goals (failure even if revenue grows)
- **Lifetime deals** (AppSumo and similar). They bring in the highest-churn, highest-support users at an LTV of zero.
- A free tier that keeps running on HUI's money after the first audit.
- Discounting that trains customers to wait for sales.
- Growth that depends on moving Upwork clients off-platform (it breaks Upwork's terms; see §6.3).

## 2. Market reference (Dec 2026, third-party listings; verify before quoting publicly)

| Product | What it does | Price |
|---|---|---|
| Search Atlas / OTTO | Automated on-site fixes + content | $99 / $199 / $399 / $999 per month; ~20% off annually; extra OTTO sites sold as add-ons |
| Alli AI | Automated on-site fixes | Agency ≈ $599/mo for 15 sites, ~$29 per extra site |
| Arvow | AI articles + autopublish | ≈ $69–$449/mo |
| Byword | AI articles | ≈ $99 (25 articles) – $299 (80) |
| SEObot | Autopilot blog | ≈ $19–$49/mo |

**Where HUI sits:** it does what Alli AI and OTTO do (audit, approve, fix the live site, track daily) **plus** writes articles like Arvow and Byword. It costs about half as much because customers pay their own AI bill (BYOK). The pitch: _"Alli AI-grade site fixing plus articles, on your own AI key, for half the price."_

## 3. Plans (hybrid structure, as chosen)

All prices in USD. Annual billing = **2 months free** (≈17% off).

| | **Free audit** | **Starter** | **Pro** | **Agency** | **Done-for-you** |
|---|---|---|---|---|---|
| Monthly | $0 | **$49** | **$129** | **$279** base | **from $799 / site** |
| Annual | – | $490/yr | $1,290/yr | $2,790/yr | – |
| Sites | 1 audit per domain | 1 | 5 | **10 included, +$19/site/mo** ($190/yr), no ceiling | per contract |
| Articles / site / month | – | 8 | 20 | 30 | 8, human-reviewed |
| Daily loop, approvals, WP apply, GSC | report only | ✓ | ✓ | ✓ | done for them |
| White-label reports, client workspaces, seats | – | – | – | ✓ (post-MVP; see §8) | ✓ |
| Who it's for | everyone (lead magnet) | solo owner | small business / freelancer with a few sites | agency | owners who want no work |

**Why these numbers**
- **Starter $49:** below Search Atlas's entry plan ($99) and in line with Arvow's solo plan. That's high enough to filter out tire-kickers, who churn most.
- **Pro $129 for 5 sites ($25.80/site):** the natural plan for a freelancer with a few clients.
- **Agency $279 for 10 sites, then $19/site:** an agency with 25 sites pays $279 + 15×$19 = **$564**, which is less than Alli AI's ~$599 for 15 sites. Per-site pricing with no ceiling is the expansion engine: every client the agency signs raises HUI's revenue with no sales effort.
- **Agency per-site price ($27.90) sits slightly above Pro ($25.80) on purpose.** Agency pays for white-label, client workspaces and more articles, not volume. A Pro customer outgrowing 5 sites moves to Agency, or can be offered Pro + extra sites at $25 each (builder's call; see §8).
- **Done-for-you $799/site/mo:** the benchmark launched this tier late. With HUI doing the work it takes about 2–3 founder hours per site per month, so margin is about 80%. It's also the product sold on Upwork (§6.3).

**Trial policy:** no free trial on paid plans. **The free audit is the trial.** Paid plans carry a **14-day money-back guarantee**, which lowers the risk of buying without giving away weeks of usage.

**Launch offer (time-boxed, not a habit):** the first 50 Agency customers get **"Founding Agency": 30% off for life while subscribed, annual only**. It locks in early agencies, speeds up annual cash, and loyalty-pricing is a churn deterrent (cancelling loses the rate).

## 4. Unit economics

### Cost to serve (HUI pays; the customer's AI key pays for AI)
| Item | Estimate per site per month |
|---|---|
| Crawling + Trigger.dev runs (daily loop, weekly full audit) | $1.50–$4 |
| Postgres, storage, Vercel, email | $0.50–$1.50 |
| **Subtotal** | **≈ $2–$5.50** |
| Stripe | 2.9% + $0.30 per charge |
| Free audits (cheap model + crawl), per audit | ≈ $0.10–$0.40; counted as acquisition cost, not cost to serve |

→ **Gross margin ≈ 88–93%** across tiers. _(Estimates; replace with measured cost per run from `runs` token/compute logs after the first 30 days.)_

### LTV by tier (model assumptions, to be replaced with measured data)
LTV = monthly revenue per account × gross margin ÷ monthly churn.

| Tier | Avg monthly revenue (annual mix counted) | Gross margin | Monthly churn (target) | **LTV** | **Max CAC at 4:1** |
|---|---|---|---|---|---|
| Starter | $45 | 90% | 7% | **≈ $580** | $145 |
| Pro | $118 | 90% | 4.5% | **≈ $2,360** | $590 |
| Agency | $279 + 8 extra sites ≈ $430 | 90% | 3% | **≈ $12,900** (before expansion) | $3,200 |
| Done-for-you | $799 | 80% | 5% | **≈ $12,800** | $3,200 |

**What this means:** one agency is worth about 22 Starter customers. **Spend sales time on agencies. Leave solo owners to self-serve and automated email.**

**Sensitivity:** if Agency churn goes from 3% to 6%, LTV halves to about $6,450. Retention work (§5) beats any price change.

## 5. Retention and expansion (the LTV engine)

**Activation: get to first value in the first session.** The target is a fix approved and applied within 24h of paying. Today's onboarding path already points that way (top 5 quick wins → subscribe → key → WordPress → queue). Add:
- A checklist on the dashboard: key ✓, WordPress ✓, first fix approved ✓, GSC ✓, topics accepted ✓.
- A "recommended model" one-click key flow per provider, with a link to get a key. BYOK is the biggest drop-off risk.

**Habit and visible value**
- **Weekly readout email** per site: score trend, fixes applied, articles published, clicks and impressions from GSC. Customers cancel when they can't see results. This email shows them every week.
- **Monthly "value delivered" summary**: "HUI made 34 fixes and published 12 articles this month."
- Agencies: client-ready white-label PDF reports, so HUI ends up in *their* client relationship. That is the strongest lock-in.

**Switching costs that come from real value:** score history, the change log, GSC history, approved topic plans. All are lost if they leave.

**Annual push**
- Default the pricing toggle to **annual**.
- Day 30 and day 60 emails to monthly customers: "Switch to annual, get 2 months free."
- Agencies: offer annual during onboarding calls.

**Cancellation flow** (Stripe Customer Portal + an in-app step first):
1. Ask the reason (one click).
2. Offer by reason: too expensive → downgrade; not using it → **pause plan at $9/mo** (keeps history, no runs, max 3 months); missing feature → log it, offer 1 month free.
3. Failed payments: Stripe Smart Retries + 3 dunning emails. Involuntary churn is often 20–40% of all churn, and this is the cheapest fix.

**Expansion paths**
- Agency extra sites ($19) — automatic.
- Starter → Pro: prompt when the customer adds a second site.
- Any tier → Done-for-you: offered to accounts with low approval activity ("Want us to run it for you?").
- Later add-ons: local SEO / GBP, extra seats, extra article packs.

## 6. Go-to-market

Ordered by expected CAC, lowest first.

### 6.1 Free audit as the main lead source (product-led, CAC ≈ $0–$20)
- Every audit = an email-verified lead. Send the **lifecycle sequence** (Kit is already connected):
  - Day 0: report + top 5 quick wins.
  - Day 1: "Here's what fixing #1 would change."
  - Day 3: case study (Snack Plushies, disclosed as founder-owned).
  - Day 7: offer (first month 20% off).
  - Day 14: re-audit nudge: "Your score may have changed."
- **Shareable report link** with "Audited by HUI · get yours free". Every report a freelancer shows a client markets HUI.
- Agency-specific prompt in the report: "Running this for a client? Audit all of them on Agency."

### 6.2 Agency outbound (CAC target ≤ $800 per agency)
- Build lists of small SEO, web design and WordPress agencies from Clutch, Google Maps, LinkedIn and agency directories.
- **The hook:** run a free HUI audit on **one of the agency's own client sites** (from their portfolio page) and send it with a 2-minute screen recording. That's specific, useful, and impossible to ignore.
- Target: 30 personalised sends/day → ~5% reply → ~25% of calls convert. Agency LTV ≈ $12.9k, so even 1 agency a week pays well.
- **Partner/affiliate program:** 30% recurring for 12 months for agencies, freelancers and SEO YouTubers who refer customers. Pay only on revenue that was actually collected.

### 6.3 Upwork (cash + proof, months 0–6)
- Sell **done-for-you work** on Upwork, delivered with HUI:
  - Project Catalog listings: "WordPress SEO audit + fixes in 48h" at **$299 / $599 / $999** (audit only / audit + top fixes / audit + fixes + 4 articles).
  - Bid on "SEO audit", "technical SEO fix", "AI SEO content" jobs.
- **Terms:** Upwork bans moving clients off-platform for 24 months unless the conversion fee is paid (13.5% of estimated annual earnings, per Upwork's help center). So **keep Upwork clients on Upwork**. Ongoing work is billed there as a monthly contract (the Done-for-you equivalent). Don't send them to HUI checkout.
- What Upwork returns: revenue from week 1, 5-star reviews, real case studies (with client permission), and live feedback on what owners actually want fixed.
- Upwork's fees (~10% freelancer fee) are fine at service margins.

### 6.4 SEO + AI-answer content on huiformula.com (CAC falls over time)
- **Run HUI on huiformula.com publicly**: a live score and "what HUI did this week". It's the best proof there is.
- **Comparison pages:** "Alli AI alternative", "Search Atlas OTTO alternative", "SEObot alternative", "Byword vs HUI". Buyers searching these are ready to buy.
- **Programmatic tool pages:** "Free SEO audit for Shopify / WordPress / Webflow / Wix", "free AI visibility check".
- **Answer-engine content:** pages written to be cited by ChatGPT and Perplexity (the benchmark got real traffic from LLM answers).

### 6.5 YouTube + short video (the benchmark's main engine)
- One long-form tutorial a week: "I let AI fix my store's SEO for 30 days (real numbers)", "How agencies automate client SEO reports", "BYOK: run SEO on your own Claude/OpenAI key".
- Cut each into 3 shorts. Every video links to the free audit.

### 6.6 Distribution footholds
- **WordPress.org plugin directory:** HUI's connector plugin, listed publicly, is free distribution in a huge market. The plugin page links to the free audit.
- Communities (helpful posts, not spam): r/SEO, r/Wordpress, r/shopify, Indie Hackers, agency Facebook and Slack groups.
- Product Hunt launch once billing and the agency features are live.

### 6.7 Paid acquisition (month 6+, only once conversion data exists)
- Google Ads on competitor and high-intent terms ("Alli AI alternative", "automated SEO tool for agencies", "free website SEO audit").
- Rule: only scale a campaign while its measured CAC stays under the tier caps in §4.

## 7. Rollout and metrics

| When | What |
|---|---|
| Weeks 0–2 | Ship billing (Stripe: plans, Agency per-site quantity, annual, money-back, pause plan, Portal). Open pricing page. Turn on the Founding Agency offer. Start Upwork listings. |
| Weeks 2–8 | Agency outbound daily. Audit lifecycle emails live. Affiliate program. First 4 comparison pages. Weekly readout email. |
| Months 2–6 | YouTube weekly. WordPress.org plugin listing. White-label reports + client workspaces. Cancellation flow + dunning. |
| Month 6+ | Paid tests on competitor terms. Done-for-you sold off Upwork too. Local SEO add-on. |

**Weekly scorecard:** free audits → signups → paid conversion %; activation (first fix applied < 24h); monthly logo churn by tier; NRR (Agency); % revenue annual; CAC and payback by channel; Upwork revenue.

## 8. What changes in the product (input to the billing plan)

- Stripe: Starter / Pro / Agency each with monthly + annual prices. Agency = base price + a **per-site quantity price** (extra sites above 10), prorated. Plus a Pause price and Founding-Agency coupon.
- The design doc's site limits (1 / 5 / 25) change to **1 / 5 / unlimited (10 included + paid extra sites)**. Adding an 11th site on Agency asks for confirmation and raises the Stripe quantity.
- Article caps stay 8 / 20 / 30 per site.
- Money-back guarantee: a manual refund within 14 days (no code needed at launch).
- Agency-only features (white-label reports, client workspaces, seats) are **post-MVP**. Until they ship, Agency is sold on site count + price, and the Founding offer bridges the gap.
- _Builder's call:_ whether Pro customers can buy extra sites at $25 instead of jumping to Agency. Suggest yes, capped at 9 sites total, to avoid a cliff.

## 9. Open questions for Edmond

1. **Price points.** Approve $49 / $129 / $279 + $19/site / $799 done-for-you, or adjust?
2. **Optional "HUI-managed AI" add-on for solo owners** (e.g. +$20/mo, HUI's key, capped usage). It removes the API-key hurdle at signup, which is likely the biggest drop-off for non-technical buyers, and it carries margin. It departs from pure BYOK. Agencies would stay BYOK.
3. **Founding Agency offer:** 30% off for life for the first 50, annual-only — yes or no?
4. **Upwork:** your profile or a HUI agency profile? Your time for done-for-you work is the limit; 5–8 managed sites is about one day a week.
