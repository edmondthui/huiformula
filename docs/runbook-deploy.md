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
| `HUI_FREE_PROVIDER` | not used | required | `anthropic`, `google`, `openai` or `openai_compatible`. |
| `HUI_FREE_MODEL` | not used | required | HUI's cheap model id for free audits. |
| `HUI_FREE_API_KEY` | not used | required | Provider key for free audits. Never logged; scrubbed from stored errors. |
| `HUI_FREE_BASE_URL` | not used | only for `openai_compatible` | Provider base URL. |
| `HUI_FREE_DAILY_TOKEN_CAP` | required | required | Global daily token cap for free audits. Vercel: the gate reserves each new free run against it. Worker: the hourly release starts queued runs under it. Unset/invalid = cap 0: every free audit queues (fail closed; one warning per process). Each free run reserves `FREE_TOKEN_BUDGET` (80,178 tokens today, derived in `src/lib/audit/estimate.ts`), so cap / 80,178 = free audits started per day. |
| `GSC_GOOGLE_CLIENT_ID` / `GSC_GOOGLE_CLIENT_SECRET` | required for GSC connect | required (token refresh) | Google OAuth client for Search Console (scopes `openid email webmasters.readonly`). Falls back to `GOOGLE_CLIENT_ID/SECRET` when unset. Redirect URI: `https://huiformula.com/api/gsc/callback`. |
| `HUI_GSC_BETA_EMAILS` | required for GSC connect | not used | Comma-separated emails (case-insensitive) allowed to connect Search Console until Google verifies the app. Everyone else sees "coming soon". |
| `HUI_BETA_EMAILS` | required | required | Comma-separated emails (trimmed, case-insensitive) in the HUI beta: daily checks, Rankings, Run now, Add a site (beta path), Review queue, Articles. The dispatcher only creates daily runs for sites whose owner is listed, so unset = no daily runs. Separate list from `HUI_GSC_BETA_EMAILS`. Synced to the worker via `WORKER_ENV`. |
| `PAGESPEED_API_KEY` | not used | optional | Without it the performance category is "Not measured". |
| `TRIGGER_SECRET_KEY` | required | provided by Trigger | Vercel uses it to trigger `audit-run`. Use the **prod** environment key. |
| `TRIGGER_PROJECT_REF` | not needed at runtime | build/deploy time | Read by `trigger.config.ts` when running the Trigger CLI. |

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
