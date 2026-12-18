# HUI deploy runbook (Plan 1: foundation + free audit)

HUI runs as two deployables that share one Postgres database:

- **Web app** on Vercel (Next.js): landing page, auth, `POST /api/free-audit`, report pages.
- **Worker** on Trigger.dev v4: the `audit-run` task (crawl, checks, AI review, report) and
  the hourly `release-queued-free-audits` schedule, and the `reap-stuck-runs` schedule (every
  10 minutes at :05, :15, ...): a free run handed off but never started is re-triggered once, then failed cleanly
  (claim + spend released, owner emailed). Both schedules must be active in the HUI project.
- The web app refuses to trigger audits (run stays queued, logs `Trigger.dev key does not belong
  to the HUI production project`) unless `TRIGGER_SECRET_KEY` can see the `release-queued-free-audits`
  schedule, so deploy the worker (which registers it) before relying on the web key.

No real values belong in this file or in the repo. Set them in each platform's dashboard.

## Environment matrix

| Variable | Vercel | Trigger worker | Notes |
| --- | --- | --- | --- |
| `DATABASE_URL` | required | required | Neon **pooled** connection string (`...-pooler...`, `sslmode=require`). Same database for both. Used by node-postgres (`pg`). |
| `BETTER_AUTH_SECRET` | required | not used | 32+ random bytes. Better Auth refuses the default secret in production. |
| `BETTER_AUTH_URL` | required | required | `https://huiformula.com`. Vercel: auth callbacks. Worker: absolute links in "audit ready" emails; without it the email is skipped with a warning. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | optional | not used | Both set = "Continue with Google" button shown and Google sign-in enabled. Redirect URI: `https://huiformula.com/api/auth/callback/google`. |
| `RESEND_API_KEY` | required | required | Vercel: verification emails. Worker: "audit ready / could not be completed" emails. |
| `EMAIL_FROM` | required | required | e.g. `HUI <hello@huiformula.com>`; domain verified in Resend. |
| `EMAIL_REPLY_TO` | optional | optional | Reply-to address on every email (e.g. `hello@huiformula.com`); omitted when unset. |
| `HUI_MASTER_KEY` | required | required (listed in `WORKER_ENV`) | base64 of 32 bytes. Vercel encrypts BYOK keys and Search Console refresh tokens (in `/api/gsc/callback`) with it; the worker decrypts them. The values **must be identical**: a mismatch makes every daily run report "Search Console was unavailable today". Generate once, never rotate casually. |
| `HUI_FREE_PROVIDER` | required | required | `anthropic`, `google`, `openai` or `openai_compatible`. |
| `HUI_FREE_MODEL` | required | required | HUI's cheap model id for free audits, and for paying accounts with no AI key of their own. |
| `HUI_FREE_API_KEY` | required | required | Provider key for free audits and the paying-account fallback. Never logged, never shown, never stored in `ai_credentials`; scrubbed from stored errors. Vercel needs it for the interview chat and to know the fallback exists (unset there = paying accounts without a key see "add your AI key"). |
| `HUI_FREE_BASE_URL` | only for `openai_compatible` | only for `openai_compatible` | Provider base URL. |
| `HUI_HOUSE_MONTHLY_TOKEN_CAP` | optional | optional | Per-account monthly token limit on HUI's key for paying accounts with no key of their own. Default 1,000,000. Set the same value in both. |
| `HUI_FREE_DAILY_TOKEN_CAP` | required | required | Global daily token cap for free audits. Vercel: the gate reserves each new free run against it. Worker: the hourly release starts queued runs under it. Unset/invalid = cap 0: every free audit queues (fail closed; one warning per process). Each free run reserves `FREE_TOKEN_BUDGET` (80,178 tokens today, derived in `src/lib/audit/estimate.ts`), so cap / 80,178 = free audits started per day. |
| `GSC_GOOGLE_CLIENT_ID` / `GSC_GOOGLE_CLIENT_SECRET` | required for GSC connect | required (token refresh) | Google OAuth client for Search Console (scopes `openid email webmasters.readonly`). Falls back to `GOOGLE_CLIENT_ID/SECRET` when unset. Redirect URI: `https://huiformula.com/api/gsc/callback`. |
| `HUI_GSC_BETA_EMAILS` | required for GSC connect | not used | Comma-separated emails (case-insensitive) allowed to connect Search Console until Google verifies the app. Everyone else sees "coming soon". |
| `HUI_BETA_EMAILS` | required | required | Comma-separated emails (trimmed, case-insensitive) in the HUI beta: daily checks, Rankings, Run now, Add a site (beta path), Review queue, Articles. The dispatcher only creates daily runs for sites whose owner is listed, so unset = no daily runs. Separate list from `HUI_GSC_BETA_EMAILS`. Synced to the worker via `WORKER_ENV`. |
| `PAGESPEED_API_KEY` | not used | optional | Without it the performance category is "Not measured". |
| `STRIPE_SECRET_KEY` | required | required (listed in `WORKER_ENV`) | A **restricted** key (`rk_`), never logged. Vercel: Checkout, Customer Portal, customers, in-app plan changes, and the extra-site sync after "Add a site" and after Agency webhooks. Worker: the nightly Agency extra-site sweep in `daily-loop-dispatch` (04:07 UTC tick). Permissions: see "Going live with billing" (Subscriptions write also covers the extra-site item create/update/delete). Without it on the worker the sweep logs its error name each night and daily dispatch is unaffected. |
| `TRIGGER_SECRET_KEY` | required | provided by Trigger | Vercel uses it to trigger `audit-run`. Use the **prod** environment key. |
| `TRIGGER_PROJECT_REF` | not needed at runtime | build/deploy time | Read by `trigger.config.ts` when running the Trigger CLI. |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` | optional (set both) | not used | Cloudflare Turnstile bot check on the free audit request (`/start`) and the waitlist form. Both set = widget shown and tokens verified server-side; either unset = no widget, no verification. The site key is inlined at build, so **redeploy** after changing it. If Cloudflare is unreachable the free audit fails closed (503 `captcha_unavailable`), the waitlist fails open. Widget hostnames in Cloudflare: `huiformula.com` (add preview hostnames, or leave previews without the keys). |

## Database migrations

Migrations live in `drizzle/` and are applied with drizzle-kit (node-postgres driver):

```sh
DATABASE_URL='<neon direct or pooled url>' pnpm db:migrate
```

- Run it **before** deploying code that needs the new schema (both the web app and the worker read it).
- Generate new migrations from `src/lib/db/schema.ts` with `pnpm db:generate --name <change>` (no database needed) and commit them.
- Migrations so far are additive except `0005` (replaces the `free_audit_claims` UNIQUE constraints with partial unique indexes on active claims), which is safe to run on a live table of this size.

## Client IP and `x-forwarded-for`

The per-IP free-audit limit uses the first hop of `x-forwarded-for`. On Vercel that header is
set by Vercel's edge and a client cannot prepend to it, so the first hop is the real client.
Do **not** put another proxy/CDN in front of Vercel without revisiting `clientIp`
(`src/lib/free-audit/handler.ts`): behind an extra proxy the first hop could be
client-controlled.

## Free-tier AI model and spend notes

- Set `HUI_FREE_MODEL` to a **non-reasoning** model (or one with thinking disabled). Reasoning/thinking tokens count against each step's `maxOutputTokens` (business type 300, per-page 500-600, action plan 4,500) and would truncate output, producing partial reports.
- `HUI_FREE_DAILY_TOKEN_CAP` bounds *reservations* (80,178 tokens per free audit), not billed tokens. Estimates assume ~3 chars/token for ASCII and 1 token per non-ASCII char; adversarial content can exceed that by up to one call per run, so worst-case real spend is about 1.4x the cap. Typical runs use far less (local e2e: 11,615). Released (failed) audits do not refund their reservation.

## Order of steps (first deploy)

1. Create the Neon database; note the pooled URL.
2. `DATABASE_URL=... pnpm db:migrate`.
3. Trigger.dev: create the project, set the worker env vars above in the **prod** environment,
   then deploy the worker: `TRIGGER_PROJECT_REF=<ref> npx trigger.dev@<installed @trigger.dev/sdk version> deploy`
   (requires `trigger.dev login`). Check the `release-queued-free-audits`, `daily-loop-dispatch` (hourly, :07) and `prune-data`
   (daily, 03:17 UTC) schedules are active in the dashboard. Confirm `GSC_GOOGLE_CLIENT_ID`,
   `GSC_GOOGLE_CLIENT_SECRET` and `HUI_MASTER_KEY` reached the worker (they are in `WORKER_ENV` in
   `trigger.config.ts`, copied from the deploying shell, so export them before running `deploy`).
4. Resend: verify the sending domain; set `RESEND_API_KEY` / `EMAIL_FROM`.
5. Google OAuth (optional): create the OAuth client with the callback URL above.
6. Vercel: set the Vercel env vars above (Production), deploy, attach `huiformula.com`.
7. Smoke test: request a free audit for a site you own, verify the email, watch the run reach
   `succeeded`, open the report, confirm the "audit ready" email links to `https://huiformula.com/audits/<id>`.

Later deploys: migrate first, then deploy the worker, then Vercel.

### Plan 4 deploy (signed-in dashboard)

No migration. Order matters:

1. Set `HUI_BETA_EMAILS` (comma-separated) in Vercel AND in the shell you deploy the worker from. Unset means no daily runs for anyone.
2. Confirm the founder's `user.email_verified = true` (daily runs and beta add-site require a verified email).
3. Deploy the worker from the branch BEFORE merging to main. Main auto-deploys Vercel, and an old worker fails beta runs.
4. Then merge to main.

### Plan 5 deploy (AI key, review queue, WordPress connector)

Migration `drizzle/0010_queue_connectors.sql` (adds `ai_credentials`, `connections`,
`change_items`, `site_settings`; additive only). No new environment variables: AI keys and
WordPress Application Passwords are encrypted with the existing secrets key. Order matters:

1. Apply migration 0010 to Neon (`pnpm db:migrate` with the production `DATABASE_URL`).
2. Deploy the worker from the branch BEFORE merging: it adds the `change-item` and
   `propose-changes` tasks and the paid-audit mode. An old worker can't run them.
3. Merge to main (Vercel deploys the web app, including `/downloads/hui-connector.zip`).

Connecting a WordPress site (owner does this; HUI never sees the WordPress login password):

1. Install the HUI Connector plugin (Settings tab → download the zip → WordPress → Plugins →
   Add New → Upload). Version 1.1.0 or later is needed for robots.txt, llms.txt, redirects and
   title templates.
2. In HUI, site → Settings → Connection → Connect WordPress. WordPress shows "HUI would like to
   connect"; sign in as an Administrator (Editors can connect but get no whole-site changes)
   and click Approve. WordPress creates the "HUI" Application Password and sends the owner
   back to HUI, connected. Fallback for sites that turn the approval screen off: "Connect with
   an Application Password instead" (Users → Profile → Application Passwords, then type it in).
3. Keep every "Automatic fixes" switch off until the dogfood protocol below has passed.

One-click connect needs `BETTER_AUTH_URL` set to HUI's https address in production (it is the
`success_url` WordPress returns to; WordPress refuses non-https callbacks outside a local
environment). WordPress puts the new password in the callback's query string, by core's
design: `/api/wp/callback` is never logged by HUI and always redirects to an address without
it, but the platform's request logs can record the URL. A password HUI can't use (wrong role,
outside the beta) is revoked in WordPress straight away.

Dogfood protocol (record results here):

1. Add an AI key at `/account/ai`. Save it once on production to confirm the provider check
   passes (base URLs are only accepted for OpenAI-compatible providers, public hosts only).
2. On coffeeinformer.com create a published test post "HUI connector test": an image without
   alt text, a broken internal link, a thin section, a long slug, no categories.
3. Review queue → Propose fixes now. For each type the connection supports: approve → check the
   live page → Undo → check it is restored. Apply and undo robots.txt, llms.txt, the tagline and
   the title template within minutes of each other. After applying llms.txt, open
   `/llms.txt` on the site. Make one item stale by editing the post in WordPress before
   approving it.
4. huiformula.com (manual mode): approve one item, paste it, Mark as done, and confirm the next
   daily check marks it Live.

## Pre-deploy checks (local, no external services)

```sh
pnpm typecheck && pnpm lint && pnpm test
pnpm build   # passes with no env at all and with production-shaped dummy env
```

The Trigger CLI's `deploy --dry-run` needs a Trigger.dev login, so it cannot run without
credentials. A local bundle check of the task files:

```sh
node_modules/.pnpm/esbuild@*/node_modules/esbuild/bin/esbuild src/trigger/audit.ts src/trigger/release-queued-free-audits.ts src/trigger/reap-stuck-runs.ts \
  src/trigger/daily-loop-dispatch.ts src/trigger/daily-run.ts src/trigger/prune-data.ts \
  --bundle --platform=node --format=esm --target=node20 --outdir=/tmp/hui-trigger-bundle --external:pg-native \
  --banner:js="import { createRequire } from 'module'; const require = createRequire(import.meta.url);"
```

## Local end-to-end check

Runs the real gate, crawler, extractor, checks, scoring and persistence against a real local
Postgres, with a fake fetch (fixture HTML for a fake site, no network), a fake model and no
email. `scripts/e2e-local.ts` refuses non-local database hosts.

```sh
# Throwaway Postgres cluster (Homebrew postgresql@15; no sudo)
PG=/usr/local/opt/postgresql@15/bin   # /opt/homebrew/opt/postgresql@15/bin on Apple Silicon
DIR=$(mktemp -d)
$PG/initdb -D $DIR/data -U hui --auth=trust -E UTF8
$PG/pg_ctl -D $DIR/data -o "-p 54329 -k $DIR -c listen_addresses=127.0.0.1" -l $DIR/log.txt start
$PG/createdb -h 127.0.0.1 -p 54329 -U hui hui_e2e

export DATABASE_URL=postgres://hui@127.0.0.1:54329/hui_e2e
pnpm db:migrate
pnpm e2e:local            # prints "E2E PASSED. Report run id: <id>"

# Optional: the report page in the dev server
BETTER_AUTH_SECRET=local-dev-secret-0123456789abcdef BETTER_AUTH_URL=http://localhost:3123 pnpm dev -p 3123
# /audits/<id> signed out -> redirect to /sign-in?next=/audits/<id>

# Stop everything you started
$PG/pg_ctl -D $DIR/data stop -m fast
```

## Daily loop operations

Scheduled tasks on the worker: `daily-loop-dispatch` (hourly, :07) and `prune-data` (daily, 03:17 UTC).
`prune-data` is data retention: it deletes snapshots of audit runs except each site's latest 2, page
changes and daily readouts older than 90 days (keeping the latest readout per site), and Search
Console daily totals older than 480 days.

Both scripts below read `DATABASE_URL` from the environment (export it first, as for `e2e:local`).

### Turn daily checks on for a site

```sh
pnpm enable-daily example.com --account owner@example.com --hour 5 --tz America/New_York
pnpm enable-daily example.com --site-id <uuid>
```

Matches existing sites by exact domain (lowercased) and requires a scope, so another user's free-audit
row for the same domain is never touched:

- `--account <email>`: only sites owned by the user with that email (case-insensitive).
- `--site-id <uuid>`: exactly that site.
- `--all`: needed only when more than one site still matches; without it the script refuses and exits non-zero.
- `--hour 0-23` and `--tz <IANA name>` are validated and optional; otherwise the site's current values are kept.

It sets `daily_enabled`, prints each updated site (id, domain, timezone, hour), exits non-zero on bad
arguments or when nothing (or too much) matches, and never creates sites.

### Move a site to another account

```sh
pnpm move-site --site-id <uuid> --to-account new-owner@example.com --dry-run
pnpm move-site --site-id <uuid> --to-account new-owner@example.com
```

Reads `DATABASE_URL` like the scripts above. The target account is matched by email (trimmed, case-insensitive)
and must already have signed up. The script prints the site id, domain, current owner's email and the target
email; `--dry-run` stops there. Otherwise it updates `sites.account_id` and `gsc_connections.account_id` in one
transaction, so the Search Console connection moves with the site. Nothing else moves: `free_audit_claims` keeps
recording who claimed the free audit. An unknown site or account exits non-zero with no write; moving a site to
its current owner is a no-op.

### Getting the first daily run (dogfood)

1. Run `enable-daily` as above with `--hour` set to the current local hour in the site's timezone (or the next one).
2. The next `daily-loop-dispatch` tick (at :07) creates that day's run and triggers it. No hand-inserted rows are needed.
3. The first run for a site is the baseline crawl (no diff, no "changes" email); the second day onward reports changes.

### Cost report

```sh
COST_TRIGGER_USD_PER_SEC=<price> COST_DB_USD_PER_GB_MONTH=<price> pnpm cost-report
```

Reads the last 30 days of `runs.usage` and the size of the daily tables, and prints per-site compute,
totals, estimated cost per site per month, and the share of not-modified fetches. Compute and fetch
figures count succeeded runs only (failed runs carry zeroed counters); emails count all runs.

| Variable | Meaning |
|---|---|
| `COST_TRIGGER_USD_PER_SEC` | Your Trigger.dev compute price per second for the machine the worker runs on. |
| `COST_DB_USD_PER_GB_MONTH` | Your Neon storage price per GB-month. |

There are no default prices: take them from your Trigger.dev and Neon plans. A missing price prints
"price not set" instead of a dollar figure.

## Billing: Stripe Customer Portal configuration

The "Manage billing" button (`/dashboard/billing`) and "Subscribe" for an account that already has a live subscription both open the Stripe Customer Portal with the default configuration, returning to `/dashboard/billing`. Configure it once per Stripe mode (sandbox and live) in Dashboard → Settings → Billing → Customer portal:

- **Cancellations:** on, mode **at end of billing period** (not immediately). Access continues until `current_period_end`; the webhook mirrors `cancel_at_period_end` and `cancel_at`, and the billing page shows "Ends on <cancel_at, else the period end>".
- **Payment methods:** customers can update their payment method (this is how a `past_due` owner fixes a failed card).
- **Invoice history:** on.
- **Subscriptions → customers can switch plans:** **off**. Plan and billing-period changes happen in the app ("Change plan" on `/dashboard/billing`), because Stripe's Portal cannot update a subscription with more than one product, and every Agency subscription with an "Agency extra site" item is one. The Portal handles payment method, invoices and cancellation only.
- **In-app plan change** (`changePlan` in `src/app/billing/actions.ts`, `src/lib/billing/plan-change.ts`): for an `active` or `trialing` subscription (a `past_due` owner is sent to the Portal to fix the card first), one `subscriptions.update` on the existing subscription, never a second one. It swaps the base item to the lookup-key price of the chosen plan and interval; leaving Agency deletes every extra-site item; on Agency an extra-site item on the other interval is swapped to the same interval's extra-site price. Discounts are left alone, except the Founding Agency discount ("30% off for life, annual only"): a change to any monthly plan removes it in a separate update with no proration, after the change itself (so the credit for unused annual time is priced at the discounted rate the customer paid; a declined paid change keeps it), and the Change plan form warns founding owners first: "Switching to monthly ends your Founding 30% discount." Annual targets keep it. Unchanged plan and interval is a no-op with a notice. It reads the live subscription under the same per-account lock as the extra-site sync, so the two never interleave.
- **Upgrades apply only once paid.** A change that is charged now (a higher plan, or monthly to annual) uses `payment_behavior: "pending_if_incomplete"`: if the card is declined, Stripe keeps the old plan and parks the change as a `pending_update` (it expires within 23 h; paying the open invoice from the Portal before then applies it, and the webhook mirrors that through `customer.subscription.pending_update_applied`). The owner sees "Your payment didn't go through, so your plan didn't change. Update your payment method and try again." with a Portal button. A declined plan change sends no "payment failed" email (its invoice has billing reason `subscription_update`, or is the pending update's invoice, and the subscription stays active); a renewal failure still does. Pending updates cannot delete items, and a subscription's items must share one interval, so Agency monthly to an annual plan runs as two updates: the extra-site items are deleted first (a credit), then the paid swap of the base item. If the paid swap is declined, the owner stays on their old Agency plan without the extra-site items for a moment; the after-commit extra-site sync adds them back. Downgrades are one update with Stripe's default payment behavior.
- **The charged plan-change update has its own request options:** 15 s timeout, 2 retries and an idempotency key (subscription, items, one-minute bucket), so a double submit or a retry never charges twice. If it still times out, the owner sees "We're confirming your plan change. Refresh in a minute." and the webhook mirrors whatever Stripe did. It holds the account's advisory lock (`agency-extra-sites:<account>`) while it waits, up to about 50 s; only that account's extra-site sync and plan changes wait on it.
- **Proration for plan changes: `always_invoice`.** An upgrade is invoiced and charged immediately for the prorated difference; a downgrade becomes account credit applied to the next invoice. Chosen so an upgrade is paid before the extra sites and articles are used, and so there is no surprise balance at renewal. The page says so next to the button. Extra-site increases are also charged now (`always_invoice`, so an annual Agency account doesn't wait a year for them; a decline moves the subscription to past_due and the usual payment-failed email follows); decreases use `create_prorations` (credit on the next invoice).
- **Agency extra sites:** the app sets the extra-site quantity (prorated) after each add over 10, after every webhook for an Agency subscription (or one that just left Agency) once the webhook's transaction commits, and in a nightly sweep. So after an upgrade to Agency unpauses sites, the extra sites are billed within seconds, not 24 h. If that after-commit sync fails it logs `stripe: agency extra-site sync after webhook failed: <error name>`, the webhook still answers 200, and the nightly sweep repairs it. The sync converges on exactly one extra-site item on the base item's interval: a duplicate or wrong-interval item is deleted (prorated).
- **Nightly extra-site sweep budget.** The 04:07 UTC sweep stops starting new accounts after 60 s and logs `agency extra-site sweep: <n> synced, <n> failed, <n> deferred to the next night`. Accounts whose mirror disagrees with their active site count go first; the rest are taken by account id, rotated one place per night, so every account is reached. A steady non-zero "deferred" means the account count outgrew the budget: raise `SWEEP_BUDGET_MS` in `src/lib/billing/site-limit.ts` (the dispatch task's `maxDuration` is 900 s).
- **Stripe calls under a lock are bounded.** Every Stripe call made while a Postgres advisory lock or transaction is held (webhook re-fetch, Checkout, customer creation, plan change, extra-site sync) is one attempt with a 5 s timeout (`IN_LOCK_STRIPE_OPTIONS` in `src/lib/billing/checkout.ts`), not the client's 15 s with 2 retries. A slow Stripe makes the webhook answer 500 (Stripe redelivers the event) or shows the action's error page; nothing is half-written.
- **Operator alerts** (`EMAIL_REPLY_TO`, else `hello@huiformula.com`): refunds, disputes, early fraud warnings, and customer link conflicts. A conflict is a checkout whose Stripe customer is already linked to another account, a subscription whose metadata names an account already linked to another customer (no second customer is linked and the subscription is not applied: fix the link by hand in `billing_customers`; the next event for that subscription applies it, and editing the subscription's metadata in the Dashboard sends one. Resending the original event does nothing, because its id is already recorded), or metadata that disagrees with the customer's account (applied to the customer's account). Each conflict alerts once per subscription; alerts carry account ids and the event id only. A failed send is retried twice (1 s, 4 s); if it still fails, the event is handed back to Stripe (the webhook answers 500 and Stripe redelivers it, which sends the alert again), for events up to a day old.
- **Business information:** terms `https://huiformula.com/terms`, privacy `https://huiformula.com/privacy`.

Checkout notes: sessions are created with `mode: "subscription"`, the account's single Stripe customer (`billing_customers`), `client_reference_id` = account id and `subscription_data.metadata.accountId`. The `founding-agency` coupon is applied automatically to Agency annual while `coupon.valid`; every other checkout allows promotion codes instead. `automatic_tax` stays off until a Stripe Tax registration exists. `/billing/success` reads only the webhook-written mirror; it never grants access from the `session_id` in the URL.

Sandbox smoke test (after the webhook endpoint is registered): buy Pro monthly with card `4242 4242 4242 4242`; `/billing/success` should flip from "Confirming your payment…" to "You're on Pro."; the `subscriptions` row should be `active`; "Manage billing" should open the Portal. Then plan changes: on an Agency account with 11+ sites (so the subscription has an extra-site item), the Portal should offer cancel, card and invoices but no plan switch; use "Change plan" on `/dashboard/billing` to move to Agency annual (both items switch to annual prices, an invoice is paid now), then to Pro (the extra-site item is removed, a credit appears for the next invoice) and check the newest sites over 5 show "Paused: over your plan's site limit". Move back to Agency and check the extra-site quantity in Stripe is set within a few seconds.

## Going live with billing

Do these in **live mode**, in this order, before the pricing page goes live (deploy order stays: migration, worker, web).

1. **Restricted key.** Dashboard, Developers, API keys, create a restricted key (`rk_live_...`) with: Customers write, Checkout Sessions write, Subscriptions write, Prices read, Products read (plans are resolved from each price's product metadata), Coupons read, Charges read (the dispute and fraud-warning alerts look up the charge's customer), Billing Portal write, Webhook endpoints read. Set it as `STRIPE_SECRET_KEY` in Vercel and the Trigger worker, then redeploy the web app: the pricing page reads the key at build time and shows the waitlist instead of the Choose buttons while it is unset.
2. **Catalog.** The restricted key cannot create Products, Prices or Coupons, so run setup with a temporary key: create a standard secret key (`sk_live_...`) or a restricted key with Products, Prices and Coupons write, run `STRIPE_SECRET_KEY=<temporary key> pnpm stripe:setup` (creates the Products, the eight lookup-keyed Prices and the `founding-agency` coupon; safe to re-run), then **revoke the temporary key** in Developers, API keys. Never set it in Vercel or the worker.
   - **Changing a price later.** Editing an amount in `src/lib/billing/plans.ts` and re-running setup creates a new Price and moves the lookup key to it. Existing subscribers stay on the old Price at the old amount (the app still recognizes it through its Product's `hui_product` metadata and its interval); only new checkouts and plan changes use the new one. Redeploy (or restart) the web app afterwards: running servers cache the lookup-key to Price map for up to 10 minutes. Moving existing subscribers to the new price is a separate, deliberate migration.
3. **Webhook endpoint.** Register `https://huiformula.com/api/stripe/webhook` with exactly these events (the ones `src/lib/billing/sync.ts` handles; any other event is ignored):
   - `checkout.session.completed`
   - `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.paused`, `customer.subscription.resumed`, `customer.subscription.pending_update_applied`, `customer.subscription.pending_update_expired`
   - `invoice.paid`, `invoice.payment_failed`
   - `charge.refunded`, `charge.dispute.created`, `radar.early_fraud_warning.created`

   Copy the signing secret into `STRIPE_WEBHOOK_SECRET` (Vercel). The endpoint must exist before the pricing page is live.
4. **Customer Portal.** Configure it as in the section above.
5. **Failed payments.** Dashboard → Settings → Billing → Subscriptions and emails → Manage failed payments: after all payment retries fail, **cancel the subscription** (not "mark as unpaid" or "leave past due"). The webhook mirrors `canceled`, which ends paid access and shows "Reactivate".
6. **Stripe Tax (not enabled in code).** First register in Edmond's tax jurisdictions in Stripe Tax and wait for an active registration. Only then ship a follow-up change that turns on `automatic_tax` and `customer_update.address: "auto"` in Checkout. Until then no tax is collected, so do not advertise tax-inclusive prices.
7. **Smoke test** with a real card on the cheapest plan, then refund it (the 14-day guarantee covers this).

### House-key fallback deploy (paying accounts without an AI key)

No migration. A paying account (subscription or beta) with no key in `ai_credentials` now runs
its AI work on HUI's free-tier key (`HUI_FREE_*`), up to `HUI_HOUSE_MONTHLY_TOKEN_CAP` tokens a
month, and the app tells them to add their own key for best results. Order:

1. Set `HUI_FREE_PROVIDER`, `HUI_FREE_MODEL`, `HUI_FREE_API_KEY` (and `HUI_FREE_BASE_URL` if
   `openai_compatible`) in Vercel Production, same values as the worker. Optional:
   `HUI_HOUSE_MONTHLY_TOKEN_CAP` in both.
2. Deploy the worker.
3. Push to main (Vercel deploys).

### Remove a site, automatic models (migration 0019)

Migration `drizzle/0019_ai_auto_models.sql` adds `ai_credentials.auto_models` (boolean, default
false; additive only). The web app and the worker both read `ai_credentials`, so **apply it before
either deploys**, or every AI key load fails on the missing column:

1. `pnpm db:migrate` with the production `DATABASE_URL`.
2. Deploy the worker.
3. Push to main (Vercel).

Worker and Vercel must agree on who has paid access: `HUI_BETA_EMAILS` has to hold the same list
in both. A beta owner missing from the worker's list gets `no_key` on topics, articles and the
other AI work, and no daily runs.

### Plan 11 (Shopify)

Migrations `drizzle/0020_shopify_connector.sql` (tables `shopify_installations` and
`shopify_webhook_events`; `connections.shop_domain`, `connected_at` and the one-live-link-per-store
index; `site_settings.storefront_password_enc`; `articles.wp_post_id` / `category_id` widened to
bigint), `0021_shopify_billing_attempt.sql` (`shopify_installations.billing_attempted_at`) and
`0022_shopify_webhook_events_shop_idx.sql` (index on `shopify_webhook_events.shop_domain`). All
additive except the two bigint widenings, which are safe on a live table. Their journal times are
later than main's 0019, so `pnpm db:migrate` applies them in order.

| Variable | Vercel | Trigger worker | Where the value comes from |
| --- | --- | --- | --- |
| `SHOPIFY_CLIENT_ID` | required | required (in `WORKER_ENV`) | Dev Dashboard → the HUI app → Settings → Client ID. The worker refreshes store tokens with it. |
| `SHOPIFY_CLIENT_SECRET` | required | required (in `WORKER_ENV`) | Same page, Client secret. Verifies install, callback and webhook HMACs (web) and refreshes tokens (worker). Never logged. |
| `SHOPIFY_APP_HANDLE` | required | required (in `WORKER_ENV`) | The app's handle (`handle` in `shopify/shopify.app.toml`, also in the app's admin URL). Kept in the startup check only: since plan 11b no plan link uses it. |
| `SHOPIFY_APP_LISTING_URL` | set after App Store approval | not used | The public App Store listing URL. Empty until approval: the Connection card then says HUI isn't in the App Store yet. |

Set none of them and HUI simply has no Shopify app. Set some but not all the required three and the
web app logs `shopify env incomplete on web: <names> not set` once at startup (the worker logs the
same with `on worker` at its daily upkeep); the line names variables only, never values. Export the
three worker variables in the shell that runs `deploy`: `WORKER_ENV` copies them from there.

Order:

1. `pnpm db:migrate` with the production `DATABASE_URL` (0020, 0021, 0022).
2. Deploy the worker (Shopify token refresh, the daily Admin API plan sweep, Shopify applies and
   article publishing).
3. Push to main (Vercel). Check the startup log has no `shopify env incomplete` line.

Task 15 adds the app configuration release, the IP allowlist and the development-store protocol.

### Plan 11b (Shopify plan sync, migration 0023)

Migration `drizzle/0023_shopify_plan_sync.sql` adds the tables `shopify_plan_remainders` and
`shopify_created_charges` and the billing columns on `shopify_installations`. Additive only, so it is
safe while the old code runs. No new environment variable. `SHOPIFY_PARTNER_API_TOKEN`,
`SHOPIFY_PARTNER_ORG_ID` and `SHOPIFY_PARTNER_APP_ID` are no longer read.

Before the migration, against production (read only):

- `0023` is not in the applied migrations.
- List `shopify_installations` rows with `billing_status = 'active'`. They were written by the old
  code; expect none but the development store.
- List Stripe Agency accounts whose sites, with their linked stores, pass 10.

Order: `pnpm db:migrate`, then the worker, then push to main (Vercel) straight after. Don't leave the
old worker running beside the new web app: its plan read doesn't see Billing API charges and can
store "no plan" for a paying store.

The app's pricing method in the Partner Dashboard must be **Manual pricing (legacy)**.

Afterwards, watch the logs for `shopify charge check of earlier charges failed`: if it repeats for a
store, its new plan is waiting for that read. Check the first real (non-test) charge by hand: the
amount, the plan HUI shows and the period end.
