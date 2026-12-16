# HUI — GitHub connector (publish articles and front-matter fixes by committing to the site's repo) — Design

Status: **draft, awaiting Edmond's approval** (written 2026-12-15). Extends `2026-12-13-hui-dashboard-queue-connectors-design.md` (review queue, `Connector` interface, safety stance) and `2026-12-15-article-writer-interview-design.md` (article lifecycle); where this document is silent, those govern. Plan: `docs/superpowers/plans/2026-12-15-hui-plan-12-github-connector.md`.

## Intent and why

Edmond asked for "connecting directly with GitHub to push changes to domains' repos to create articles". Many sites are not on a CMS: their pages are Markdown/MDX files in a GitHub repo (Astro, Hugo, Jekyll, Eleventy, Next.js, Docusaurus) and the host (Vercel, Netlify, Cloudflare Pages, GitHub Pages) deploys on every merge. Today those sites are in manual mode: HUI writes the article and the owner copies it into the repo by hand. This connector does that step: an approved article becomes a new file in the repo, and approved title/description fixes become one-line front-matter edits.

## Goals

1. An owner connects a site to **one repo and one branch** through a HUI GitHub App, without giving HUI a personal token.
2. HUI works out where articles live and what their front matter looks like, shows the exact file it would create, and the owner confirms before anything is written.
3. Approve on an article commits one new `.md`/`.mdx` file: as a **pull request** (default) or straight to the branch (opt-in per site). Unpublish removes it the same way.
4. Typed fixes `seo_title` and `meta_description` on pages that map to a content file are applied as front-matter edits, with the existing stale check and undo.
5. HUI learns that a pull request was merged or closed (webhook, with a daily re-check) and moves the article or fix to the right state.

## Non-goals (v1)

- Any change outside the configured content directory: no code, components, layouts, config, `package.json`, lockfiles, `.github/` or workflow files. No commits of more than one file. No force-push, no merging its own pull requests, no branch deletion other than HUI's own `hui/*` branches.
- Images (the article writer produces none yet; the image directory is recorded for later).
- Change types other than `seo_title` and `meta_description` (everything else stays manual on GitHub sites).
- GitLab, Bitbucket, GitHub Enterprise Server. Monorepos with several sites are supported only as "one content directory per site".
- Watching the host's deploy. "Published" means "merged into the branch"; the next daily check sees the live page.

## Anti-goals (binding, from the queue spec)

- A file reaches the deploy branch without the owner's approval while that type's auto switch is off.
- HUI overwrites an edit the owner made after the proposal.
- A token, the App private key or the webhook secret in logs, errors, run rows, UI or client props. Article text in logs.
- A HUI user gets HUI to write to a repo they cannot push to themselves.

## Approaches considered (auth)

| | GitHub App (chosen) | OAuth app | Personal access token |
|---|---|---|---|
| Scope | Only the repos the owner selects at install; only Contents, Pull requests, Metadata | `repo` scope = every repo the user can reach, including code and settings | Whatever the user ticked; fine-grained PATs are good but pasted by hand |
| What HUI stores | Nothing secret: an installation id and a repo id | A long-lived user token (encrypted) | A long-lived token (encrypted) |
| Token life | Installation tokens last one hour, minted per job, narrowed to one repo | Until revoked | Until expiry/revoke |
| If HUI is breached | Attacker needs HUI's App private key (env only); the blast radius is content files in selected repos, and GitHub itself refuses workflow-file writes because HUI never has the Workflows permission | Every repo of every user | Every pasted token |
| Commits appear as | `hui[bot]` | The user | The user |
| Uninstall | One click in GitHub; HUI is told by webhook | Revoke in GitHub settings | Delete token |

Chosen: **GitHub App**. It is the only option where HUI holds no customer secret at rest and where "only content, never workflows" is enforced by GitHub as well as by HUI.

**Dependency:** none added. The App JWT is one RS256 signature (`node:crypto` `createSign("RSA-SHA256")`), the webhook check is one HMAC (`createHmac` + `timingSafeEqual`), and the REST calls are about a dozen endpoints through the existing `safeFetch` / `FetchLike` seam (which is what the tests fake). `@octokit/app` would bring its own fetch layer, auth strategies and a dozen transitive packages for the same dozen calls; `jose` would replace about fifteen lines. `octokit` is not in `package.json` today.

## Design

### 1. The HUI GitHub App (registered once by Edmond)

- Repository permissions: **Contents: read and write**, **Pull requests: read and write**, **Metadata: read**. No Workflows, Actions, Administration, Secrets or organization permissions.
- Subscribed events: **Pull request**, **Repository** (rename/transfer). `installation` and `installation_repositories` are delivered to every App without subscribing.
- Callback URL and Setup URL: `https://huiformula.com/api/github/callback`, with **Redirect on update** on. **"Request user authorization (OAuth) during installation" stays off** (with it on GitHub picks the redirect and HUI cannot send its own `state` / PKCE).
- Webhook URL `https://huiformula.com/api/github/webhook` with a secret.
- Env (web and Trigger worker; never in the database): `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY` (PEM, base64), `GITHUB_APP_WEBHOOK_SECRET`, `GITHUB_APP_SLUG`. Missing env = the Connect GitHub button is not shown.
- Later permission changes need each owner's approval in GitHub (they keep the old permissions until then), so v1 asks for exactly what it uses.

### 2. Connecting a site (Settings → Connection)

A site has one connector: WordPress, GitHub or manual. Connecting GitHub is refused while WordPress is active (disconnect first), and the reverse.

1. **Connect GitHub** (server action; session, ownership and paid access re-checked): seals a state cookie (site, account, nonce, PKCE verifier, 10 minutes; same sealed-cookie pattern as the WordPress one-click connect) and sends the owner to GitHub's authorize page (`/login/oauth/authorize` with `client_id`, `redirect_uri`, `state`, `code_challenge`, `S256`).
2. **Callback** exchanges the code for a **user access token**, used only inside this connect attempt and never written to the database. It lists the App's installations that user can reach (`GET /user/installations`). None → the owner is sent to `https://github.com/apps/<slug>/installations/new` to install on **selected repositories**; GitHub sends them back to the same callback, which runs step 1 again (at most twice).
3. **Pick a repo and branch.** HUI lists repos from `GET /user/installations/{id}/repositories` and offers only those where the user has **push** permission. The default branch is prefilled.
4. HUI stores installation id, repo id, full name, branch. No secret is stored.

**Why the user token:** GitHub's docs warn that the `installation_id` sent to a setup URL can be spoofed and must not be trusted. HUI never reads it; an installation counts only when GitHub lists it for the signed-in GitHub user. The push check closes the second hole: without it a read-only member of an organization where the App is installed could have HUI commit to a repo they cannot write to themselves.

Known limit: HUI does not hear when a person later loses push access to the repo. The repo's admins control this by removing the repo from the installation, which HUI does hear about.

### 3. Content settings (detected, then confirmed)

Per site, stored as JSON on the connection and inactive until the owner confirms:

| Setting | Example | Detection |
|---|---|---|
| Framework | `astro` | Root files: `astro.config.*`, `hugo.toml`/`config.toml` + `content/`, `_config.yml` + `_posts/`, `.eleventy.js`/`eleventy.config.*`, `next.config.*`, `docusaurus.config.*`; else `other` |
| Content directory | `src/content/blog` | Framework's usual folders first, else the folder with the most `.md`/`.mdx` files that have front matter |
| File format | `mdx` | Majority extension in that folder |
| Filename pattern | `{slug}.{ext}`, `{date}-{slug}.{ext}` (Jekyll, Docusaurus), `{slug}/index.{ext}` (page bundles) | Shape of existing filenames |
| Front matter | syntax (`---` YAML or `+++` TOML) and which key holds title, description, date, slug, draft (`draft: true` or `published: false`) | Keys in up to 3 existing files |
| Fixed extra keys | `layout: post`, `author: Edmond` | Keys with the same plain value in every sampled file |
| SEO title key | `seoTitle`, or none | Only a key that is clearly the `<title>`; plain `title` is offered with the warning "this also changes the headline on the page" |
| URL pattern | `/blog/{slug}/` | Matching file slugs against URLs HUI already crawled |
| Image directory | `public/images/blog` | Recorded; nothing is written there in v1 |

- Detection reads the branch's file tree once and up to 3 files (about 6 requests).
- **Preview:** Settings shows the path and the full text of the file HUI would create for a sample article, built by the same function the publisher uses. The owner edits any setting and confirms. Until then the site behaves as manual.
- Validation on save: the content directory is a relative folder, not empty, no `..`, not under `.github`; the pattern contains `{slug}` and ends in `.{ext}`.
- An empty repo folder (first article ever) gets framework defaults and the same preview.

### 4. Publish mode

- **Pull request (default).** HUI commits to its own branch (`hui/article-<slug>`, or the rolling `hui/fixes-<n>` for fixes) and opens a pull request into the site's branch. Nothing deploys to production until the owner merges on GitHub; hosts that build previews show the article first. This is the default because a file that fails the site's build (for example an Astro content schema with a required field HUI didn't know) is caught in the pull request, not on the live site.
- **Direct commit (opt-in per site).** Approve commits straight to the branch and the host deploys. Settings says so plainly: "Approved articles go live without a second check on GitHub." A protected branch refuses this; HUI then shows "GitHub refused a direct commit to `<branch>`. Switch this site to pull requests." and changes nothing.

HUI's approval (Approve on the article, or the review queue) is always required first. The pull request is a second gate on GitHub's side, never a replacement for the first.

### 5. Articles

Fits the existing lifecycle (`ready → publishing → published`, Unpublish back to `ready`) and the `publish-article` task; no new status.

- **Approve** → `publishing` → task builds the file: front matter from the confirmed settings (title, description, date, slug, draft flag from the site's existing "When you approve: draft / published" setting when the site has a draft key, fixed extra keys), body converted from HUI's sanitized HTML (`p, h2, h3, ul, ol, li, strong, em, a`) to Markdown. For `.mdx`, `{`, `}` and `<` in text are escaped so the file cannot break the build or inject a component.
- **Path** comes from the pattern and the sanitized slug and is checked to be inside the content directory.
- **Direct commit:** one `PUT …/contents/{path}` on the branch → `published`.
- **Pull request:** branch from the branch head, commit the file there, open the pull request → the article stays `publishing` with the pull request's number and link; the page says "Pull request open. Merge it on GitHub to publish." (the 30-minute stuck-publish reaper skips articles that have a pull request). Merged → `published`. Closed without merging → `ready` with "The pull request was closed without merging."; HUI deletes its branch.
- **No duplicates:** before creating, HUI reads the path. Same content already there (compared by git blob SHA) → adopted. Different content there → back to `ready` with "A file already exists at `<path>`. Change the article's slug." An existing `hui/…` branch or open pull request from an earlier attempt is reused.
- **Unpublish:** an open, unmerged pull request is closed and its branch deleted → `ready`. A merged or directly committed article is removed by a **new commit** (direct mode) or a **new pull request** (pull-request mode) that deletes the file; history keeps it. Option per site: set the draft flag instead of deleting (only when the site has a draft key). If the file is already gone → "This file was already removed from the repo." If the owner edited the file since HUI published it (blob SHA differs), Unpublish still proceeds and says so.
- Manual sites keep Copy / Download / Mark as published.

### 6. Typed fixes (review queue)

- **Capabilities:** `meta_description` when a description key is set; `seo_title` when an SEO title key is set. Every other change type on a GitHub site is a manual item, as today.
- **URL → file:** the content directory's files are indexed by slug (filename, minus date prefix and `/index`). A crawled URL that fits the URL pattern and matches exactly one file is a `file` target carrying the repo path; anything else (pages built from code, two candidates) stays manual.
- **Read** = the key's value in the file on the site's branch. `null` = key absent. A key HUI cannot edit safely (multi-line, anchors, duplicate key, nested) reads as "Could not read" and the item is manual.
- **Write** = replace that one line (or insert it before the closing delimiter, or remove it when undoing to "nothing set"). The rest of the file stays byte-identical, including line endings.
- **Stale check, two layers:** (1) the existing value comparison in `applyItem` (the value on the branch must still equal the value at proposal time), so an unrelated edit to the article body does not block a title fix; (2) the write sends the **blob SHA** it just read, and GitHub rejects it with 409 if the file changed in between, so nothing is ever overwritten. A 409 is retried, which re-runs the value check.
- **Direct commit:** read → write → read back → `applied`, exactly as WordPress.
- **Pull request:** fixes collect as commits on one rolling branch per site with one open pull request ("HUI fixes"). The item stays `approved` and shows "In pull request #N. Merge it on GitHub." On merge HUI re-reads each value on the branch: equal to the proposal → `applied`; different → `failed` with what is there now. Closed without merging → items return to `pending`. (Same shape as manual mode's "approved, then verified later".)
- **Undo** = a new commit (or pull request) writing the pre-change value back, behind the same stale check against the applied value. No history is rewritten.
- **Auto switches** work as elsewhere and stay off by default. With pull requests on, an automatic fix opens or extends the pull request; it still does not deploy until merged.

### 7. Webhooks and re-checks

`POST /api/github/webhook`: reads the raw body, checks `X-Hub-Signature-256` (`sha256=` + HMAC-SHA256 hex of the body with the webhook secret, constant-time compare) before parsing, records `X-GitHub-Delivery` so a redelivery is answered 200 and not handled twice, and replies within GitHub's 10 seconds by doing only database work or queueing a task.

| Event | HUI does |
|---|---|
| `installation` `deleted` | Site connections on it → `disconnected`; open items say "Connect GitHub again". Nothing to wipe (no stored secret) |
| `installation` `suspend` / `unsuspend` | → `error` "The HUI app is suspended on GitHub." / re-checked and back to `active` |
| `installation_repositories` `removed` | Connections to that repo → `error` "HUI no longer has access to `<repo>`." |
| `repository` `renamed` / `transferred` | Stored full name updated |
| `pull_request` `closed` | If the number belongs to a HUI article or fix: queue `github-sync`, which asks GitHub for the pull request's real state and verifies the file on the branch (§5, §6) |
| anything else | 200, ignored |

Webhooks are only a prompt. The same `syncPullRequest` runs from the daily check for every open HUI pull request (one request each), so a missed delivery is caught within a day.

### 8. Rate limits and failure handling

- Installation tokens get 5,000 requests/hour per installation; GitHub's secondary limits are about 80 content-creating requests/minute and 500/hour. A publish is about 6 requests, a fix 3, detection 6.
- GitHub requires file writes to one repo to be serial; HUI already runs one publish and one change item per site at a time (`concurrencyKey` = site).
- 403/429 with `retry-after` or `x-ratelimit-remaining: 0` → transient, retried after the stated wait (bounded); other 5xx and timeouts → transient; 401 → mint a new token once; "not accessible" 403/404 on the repo → connection `error`, item `failed` with plain copy, no retry loop.
- Tokens are minted per task run with `repository_ids: [repo]` and only the three permissions, kept in memory, never stored or logged. Errors shown to owners are HUI's fixed copy plus the HTTP status, never GitHub's raw text.
- All requests go to `https://api.github.com` only (and `github.com/login/oauth/access_token` for the code exchange), through `safeFetch`, 20 s timeout, pinned `X-GitHub-Api-Version`.

### 9. Guard rails (what makes "content only" true)

1. GitHub permissions: no Workflows permission, so GitHub rejects any write under `.github/workflows` whatever HUI sends.
2. One choke point in HUI's client: every write path must be inside the confirmed content directory, end in `.md`/`.mdx`, contain no `..`, and not start with `.github/`; refused before any request. Slugs pass the existing `sanitizeSlug`.
3. Edits touch regular files only (git mode `100644`), never symlinks or submodules.
4. HUI's branches are always `hui/…`; it deletes only those.
5. One file per commit; commit messages and pull-request text carry the article title and a link to HUI, never the article body.

### 10. Data (builder refines)

- `github_connections` (one per site): installation id, repo id, repo full name, branch, publish mode (`pr` | `commit`), unpublish mode (`delete` | `draft`), content settings JSON, confirmed-at, status (`active` | `error` | `disconnected`), last error, last checked, who connected.
- `github_events`: delivery id (primary key), event, received-at; pruned after 30 days.
- `articles`: repo path, blob SHA, HUI branch, pull request number and link, pending action (`publish` | `unpublish`).
- `change_items`: `mode` gains `github`; pull request number, pending action (`apply` | `undo`). `ChangeTarget` gains object type `file` and `repoPath`.
- Account deletion removes all of it. The privacy page names GitHub as a processor of article files the owner approves.

A separate table (like `gsc_connections`) is used instead of widening `connections`, whose columns are WordPress-shaped and which plan 11 (Shopify) is expected to touch.

## GitHub API facts checked on 2026-12-15 (docs.github.com)

- App JWT: RS256, `iat` 60 s in the past, `exp` at most 10 minutes ahead, `iss` = client ID (recommended) or app ID, sent as `Authorization: Bearer`.
- `POST /app/installations/{installation_id}/access_tokens` (JWT auth; optional `repositories` / `repository_ids` / `permissions`; returns `token`, `expires_at`; tokens expire after one hour; the token format is changing, so never assume a length).
- `GET /user/installations`, `GET /user/installations/{installation_id}/repositories` (user access token; each repo carries `permissions`). User token: `POST https://github.com/login/oauth/access_token` with `client_id`, `client_secret`, `code`, `redirect_uri`, `code_verifier`.
- Setup URL: GitHub adds `installation_id`; "Bad actors can hit this URL with a spoofed `installation_id`."
- `GET /repos/{owner}/{repo}/contents/{path}?ref=` (≤ 1 MB with content; 404 = absent). `PUT …/contents/{path}` (`message`, `content` base64, `branch`, `sha` required when replacing; 200/201/404/409/422; returns `content.sha`, `commit.sha`). `DELETE …/contents/{path}` (`message`, `sha`, `branch`). PUT and DELETE must be used serially.
- `GET /repos/{owner}/{repo}/git/ref/heads/{branch}`, `POST …/git/refs` (`ref: refs/heads/…`, `sha`; 422 when it exists), `DELETE …/git/refs/heads/{branch}`, `GET …/git/trees/{sha}?recursive=1` (`truncated` flag; 100,000 entries / 7 MB).
- `POST /repos/{owner}/{repo}/pulls` (`title`, `head`, `base`, `body`, `draft`), `GET …/pulls/{n}` (`state`, `merged`), `PATCH …/pulls/{n}` (`state: closed`), `GET …/pulls?head=owner:branch&state=open`.
- Permissions page: contents PUT/DELETE and `POST git/refs` need Contents write, and are also listed under Workflows (needed only for `.github/workflows` paths); pulls need Pull requests write; `GET /repos/{owner}/{repo}` needs Metadata read.
- Webhooks: `X-Hub-Signature-256`, `X-GitHub-Event`, `X-GitHub-Delivery` (same value on redelivery); reply 2xx within 10 seconds; `pull_request` needs Pull requests read; `repository` needs Metadata read; `installation` (`created`, `deleted`, `suspend`, `unsuspend`, `new_permissions_accepted`) and `installation_repositories` (`added`, `removed`) come by default.
- Rate limits: 5,000/hour per installation (more for large installations, up to 12,500; 15,000 on Enterprise Cloud); secondary 100 concurrent, 900 points/minute, 80 content-creating/minute and 500/hour; `retry-after`, `x-ratelimit-remaining`, `x-ratelimit-reset`.

Not confirmed, and the design does not rely on them: whether the install URL's `state` is echoed back (HUI's state lives in its own cookie); the exact status GitHub returns for a commit refused by branch protection (the builder checks on a real protected branch and maps it to the fixed copy); whether `2022-11-28` is still the newest REST API version (the builder checks `GET /versions`).

## Success criteria

- On a test repo for each of Astro, Hugo, Jekyll and Next.js (MDX), detection proposes settings the owner accepts with at most one edit, and the previewed file builds on the framework.
- One article goes Approve → pull request → merge → `published`, and Unpublish removes it, with no hand edits. The same in direct-commit mode.
- One `meta_description` fix is applied, verified and undone; an owner edit between proposal and approval leaves the file untouched and the item `stale`.
- A forged webhook, a spoofed `installation_id`, a read-only collaborator and a slug aimed outside the content directory are each refused (tested).
- No token or key appears in any log line, run row or error (tested).

## Open decisions (each with the recommended default)

1. **Default publish mode.** Recommend **pull request**, direct commit opt-in per site. Edmond's own sites can switch to direct once a few articles have built cleanly.
2. **Unpublish: delete the file or set draft.** Recommend **delete** (works on every framework; git history keeps the file); "set draft" offered only where a draft key was detected.
3. **Article status while a pull request is open.** Recommend keeping **`publishing` plus pull-request fields** (no new status string to thread through every screen and count). Alternative: a new `awaiting_merge` status.
4. **Fixes in pull-request mode: one rolling pull request per site or one per fix.** Recommend **one rolling pull request** (a bulk approve of 30 descriptions is one review and one deploy, not 30). Cost: a single fix cannot be withdrawn from HUI once it is in the pull request; the owner closes the pull request and all its fixes return to the queue.
5. **Editing plain `title` as the SEO title.** Recommend **off unless the owner picks it** in settings, with the headline warning; sites with a separate SEO title key get it automatically.
6. **YAML handling.** Recommend **no YAML library**: HUI edits single-line top-level keys only and treats anything else as manual. Alternative: add the `yaml` package to handle block scalars and nested `seo:` objects (more coverage, one dependency, more ways to reformat a customer's file).
7. **Who can use it.** Recommend **same gate as the WordPress connector** (paid or beta), on every plan; no extra price.
8. **App name and bot identity.** Recommend App name **"HUI"** (commits show as `hui[bot]`), owned by the Post Earth Holdings GitHub organization, public so any customer can install it.
9. **First dogfood site.** huiformula.com is this Next.js app and has **no Markdown blog folder today** (pages are code under `src/app`). Recommend proving the connector on a small throwaway Astro repo first, and adding a `content/blog` MDX route to huiformula.com as its own small piece of work before pointing HUI at this repo.
10. **Order against plan 11 (Shopify).** Both plans generalize the places that say `"wordpress"` (queue `mode`, `Connector.platform`, apply/undo copy). Recommend whichever lands first does that generalization (plan 12 Task 2) and the other rebases onto it.
