# HUI Plan 12 — GitHub connector Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An owner connects a site to one GitHub repo and branch through the HUI GitHub App, confirms where articles live, and from then on an approved article becomes a new Markdown/MDX file (pull request by default, direct commit opt-in), Unpublish removes it, and approved `seo_title` / `meta_description` fixes become one-line front-matter edits with the existing stale check and undo. Merges and closes on GitHub flow back into HUI.

**Architecture:** A third connector platform, `github`, next to `wordpress` and `manual`. Two new tables (`github_connections`, `github_events`) plus pull-request columns on `articles` and `change_items`; no secret is stored (App private key and webhook secret live in env; one-hour installation tokens are minted per task run, narrowed to one repo). `src/lib/github/` holds App auth, a small REST client over `safeFetch` with one path guard, front-matter and Markdown code, detection, and `syncPullRequest`. Typed fixes go through the existing `Connector.read`/`write` and `applyItem`; articles go through the existing `publish-article` task, which dispatches by platform. A signed webhook route and the daily run both call `syncPullRequest`.

**Tech Stack:** Next.js 16.5 App Router (route handlers, server actions, cacheComponents — read `node_modules/next/dist/docs/app/api-reference/file-conventions/route.md` and `…/getting-started/route-handlers.md` first), Drizzle + Postgres (PGlite in tests), Trigger.dev v4, `node:crypto` (RS256 JWT, HMAC), cheerio (already installed), zod, Vitest. **No new dependencies** (no octokit, no jose, no YAML or Markdown library).

**Spec:** `docs/superpowers/specs/2026-12-15-github-connector-design.md` (**draft — do not start until Edmond approves it and its Open decisions**; this plan assumes every recommended default). Also read `2026-12-13-hui-dashboard-queue-connectors-design.md` §4–§5 and `2026-12-15-article-writer-interview-design.md` "Review and publish".

## Global Constraints

- Nothing is written to a repo without the owner's approval in HUI (article Approve, or a review-queue approval, or an auto switch the owner turned on; all auto switches default off). A pull request is a second gate, never a replacement.
- **Content only.** Every write goes through `assertWritablePath`: inside the confirmed content directory, extension `.md` or `.mdx`, no `..`, no leading `/`, never under `.github/`. One file per commit. HUI creates and deletes only branches named `hui/…`. No force-push, no merge, no tree/commit Git Data writes.
- Requests go only to `https://api.github.com` and `https://github.com/login/oauth/access_token`, through `safeFetch`, 20 s timeout, `redirect: "manual"`, headers `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28` (confirm against `GET /versions` in Task 3), `User-Agent: HUI-Connector`.
- Secrets: `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_WEBHOOK_SECRET` in env only (web + Trigger worker). Installation tokens and the user token are never stored in the database and never logged; the user token lives at most 10 minutes in a sealed httpOnly cookie (`sealWithKey` + `deriveSubkey`). Logs carry `err.name` and HTTP status only: no tokens, no article text, no file content, no GitHub response bodies. Owner-facing errors are fixed copy.
- The `installation_id` query parameter is never read. An installation counts only when `GET /user/installations` lists it for the signed-in GitHub user, and a repo only when that user has `permissions.push`.
- Every server action and route re-checks session, ownership (`getOwnedSite` else `notFound()`) and paid/beta access (`hasPaidAccess(await getAccountEntitlement(db, user))`), same as `requirePaidOwner` in `src/app/(app)/sites/[siteId]/settings/actions.ts`. Connecting is refused on a paused site; review, publish and unpublish of existing work stay open (`allowPaused`).
- Stale check before every fix write: the value on the branch must equal the stored value (`normalizeValue`), and the write sends the blob `sha` it just read; a 409 is transient (retry re-reads). A front-matter edit changes one line; every other byte of the file is unchanged.
- Statuses are unchanged: articles `ready → publishing → published`; change items `pending / approved / rejected / applied / failed / stale / rolled_back`. "Waiting for merge" is `publishing` (article) or `approved` (item) with a pull-request number.
- One connector per site: connecting GitHub is refused while a WordPress connection is `active`, and the reverse.
- Route handlers export no `dynamic` / `runtime` / `revalidate` (unsupported with cacheComponents); `params` is a Promise.
- **Migration number: the next free one after plan 11 (Shopify).** Today the journal ends at `0018`; plans 9 and 10 claim the next ones and plan 11 may add one. Check `drizzle/meta/_journal.json` and take the next free index; the name is `github_connector`.
- **Shared files with plan 11** (expect to rebase, not redesign): `src/lib/db/schema.ts` (additive columns), `src/lib/connectors/types.ts` and `registry.ts` (platform union and lookup), `src/lib/queue/apply.ts` / `items.ts` / `propose.ts` and the queue UI (Task 2), `src/trigger/publish-article.ts`, `src/components/site/connection-card.tsx`, `src/lib/account/delete.ts`. If plan 11 has landed, Task 2 shrinks to adding `"github"` to what it built.
- Commit trailer: `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`. Deploy order: migration → worker → web. Do not touch unrelated uncommitted files in the working tree.

## Review Focus

1. **Someone opens the callback with another account's `installation_id`, or a read-only member of an organization tries to connect its repo** → refused, nothing stored, no installation token minted. (Task 7: `ignores a spoofed installation_id`, `refuses a repo the user cannot push to`)
2. **A slug, pattern or content directory aimed at `../`, `.github/workflows/x.yml` or `package.json`** → `assertWritablePath` throws before any request is made. (Task 4: `refuses paths outside the content directory without calling GitHub`)
3. **The owner edits the file after HUI proposed a fix, or between HUI's read and its write** → item `stale` with no write; a 409 on the `sha` is retried and never forced; after a successful edit every byte outside the changed line is identical. (Task 8: `owner edit before approval marks the item stale`, `409 on the blob sha is transient`; Task 5: `changes one line and nothing else`)
4. **The publish task dies after GitHub accepted the commit, then retries; or a different file already sits at the article's path** → no second file, branch or pull request; the foreign file is never overwritten. (Task 9: `adopts the file an earlier attempt committed`, `refuses to overwrite a different file at the path`)
5. **A forged or replayed webhook, a pull request closed without merging, or one merged after the owner changed the value** → 400 / handled once / article back to `ready` / item `failed` with what is on the branch, never `applied` on GitHub's word alone. (Task 10: `rejects a bad signature before parsing`, `a redelivery is handled once`, `merged but different value fails the item`)

---

### Task 1: Schema, migration, types

**Files:**
- Modify: `src/lib/db/schema.ts`, `src/lib/queue/types.ts`, `src/lib/account/delete.ts`
- Create: `drizzle/<next>_github_connector.sql` (`pnpm db:generate --name github_connector`), `src/lib/github/types.ts`
- Test: `tests/lib/db/github-schema.test.ts`, `tests/lib/account/delete.test.ts` (extend), `tests/lib/queue/types.test.ts` (extend)

**Interfaces:**
- Produces (`src/lib/github/types.ts`):
  - `type PublishMode = "pr" | "commit"`; `type UnpublishMode = "delete" | "draft"`; `type Framework = "astro" | "hugo" | "jekyll" | "eleventy" | "next" | "docusaurus" | "other"`.
  - `interface GithubContentConfig { framework: Framework; contentDir: string; format: "md" | "mdx"; filenamePattern: string; frontmatter: { syntax: "yaml" | "toml"; titleKey: string; descriptionKey: string | null; dateKey: string | null; dateFormat: "date" | "datetime"; slugKey: string | null; draftKey: string | null; draftPolarity: "draft" | "published"; extra: Record<string, string> }; seoTitleKey: string | null; urlPattern: string | null; imageDir: string | null }`.
  - `HUI_BRANCH_PREFIX = "hui/"`, `MAX_FILE_BYTES = 1_000_000`, `GITHUB_COPY` (fixed owner-facing strings used by later tasks: `notConnected`, `lostAccess`, `suspended`, `removed`, `protectedBranch(branch)`, `fileExists(path)`, `prOpen`, `prClosed`, `fileGone`, `editedSince`, `publishFailed`, `unpublishFailed`, `frontmatterUnsafe`).
- Produces (schema):
  - `githubConnections` (`github_connections`): `siteId` uuid PK → sites, `installationId` bigint (mode number), `repoId` bigint, `repoFullName` text, `branch` text, `publishMode` text default `'pr'`, `unpublishMode` text default `'delete'`, `config` jsonb `GithubContentConfig | null`, `configConfirmedAt` timestamptz null, `status` text (`"active" | "error" | "disconnected"`), `lastError` text null, `lastCheckedAt` timestamptz null, `connectedBy` text, `createdAt`; index on `installationId`, index on `repoId`.
  - `githubEvents` (`github_events`): `deliveryId` text PK, `event` text, `receivedAt` timestamptz default now.
  - `articles` adds `githubPath` text, `githubBlobSha` text, `githubBranch` text, `githubPrNumber` integer, `githubPrUrl` text, `githubPending` text `$type<"publish" | "unpublish">()` (all null).
  - `changeItems.mode` type widens to `"wordpress" | "github" | "manual"`; adds `githubPrNumber` integer null, `githubPending` text `$type<"apply" | "undo">()` null; index on (`site_id`, `github_pr_number`).
  - `ChangeTarget.objectType` adds `"file"`; new optional `repoPath?: string` (not part of `targetKey`; a file target keys as `file:<url>`).

- [ ] **Step 1: Write failing tests**: `a site has at most one github connection`; `defaults are pull request and delete, config null`; `the same delivery id cannot be inserted twice`; `targetKey of a file target is file:<url>`; `deleteAccount removes github connections` (and leaves `github_events` alone: they hold no account data).
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/db/github-schema.test.ts tests/lib/account/delete.test.ts tests/lib/queue/types.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** schema, types, additive migration (keep the journal in sync), deletion.
- [ ] **Step 4: Run** the tests and `pnpm typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(github): schema for connections, events and pull-request tracking`

---

### Task 2: Platform seam — everything that says `"wordpress"` when it means "connected" (merge point with plan 11)

**Files:**
- Modify: `src/lib/connectors/types.ts`, `src/lib/queue/apply.ts`, `src/lib/queue/items.ts`, `src/lib/queue/propose.ts`, `src/lib/dashboard/queue.ts`, `src/lib/dashboard/article.ts`, `src/app/(app)/sites/[siteId]/queue/actions.ts`, `src/components/site/queue-item.tsx`, `src/components/site/article-review.tsx`, `src/app/(app)/sites/[siteId]/articles/[articleId]/page.tsx`
- Create: `src/lib/connectors/platform.ts`
- Test: `tests/lib/connectors/platform.test.ts`; existing `tests/lib/queue/*.test.ts`, `tests/app/queue-actions.test.ts`, `tests/lib/articles/publish.test.ts` must stay green unchanged

**Interfaces:**
- Produces (`platform.ts`):
  - `type Platform = "wordpress" | "github" | "manual"`; `type ConnectedPlatform = Exclude<Platform, "manual">`.
  - `isConnected(mode: Platform): mode is ConnectedPlatform`.
  - `PLATFORM_LABEL: Record<ConnectedPlatform, string>` (`WordPress`, `GitHub`); `platformCopy(platform: ConnectedPlatform): { notConnected: string; authFailed: string; different: string; generic: string }` — the WordPress strings are the current constants in `apply.ts`, byte for byte.
- Changes: `Connector.platform: Platform`; `WriteResult` gains `pending?: { prNumber: number; prUrl: string }`; `applyItem` / `undoItem` / `abandonChangeItem` / `items.ts` / `propose.ts` claim and filter with `isConnected(mode)` and `item.mode === connector.platform` in place of `=== "wordpress"`; `ApplyResult` adds `"awaiting_merge"`, `UndoResult` adds `"awaiting_merge"` (produced only in Task 8); queue and article views carry `platform: Platform`.
- No behaviour change for WordPress or manual sites in this task.

- [ ] **Step 1: Write failing tests**: `isConnected is false only for manual`; `WordPress copy is unchanged`; in `apply.test.ts` add `an item whose mode differs from the connector's platform fails with the not-connected copy`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/connectors/platform.test.ts tests/lib/queue` — Expected: FAIL (new tests only).
- [ ] **Step 3: Implement**; `rg '"wordpress"' src` afterwards should hit only WordPress-specific code (the WordPress connector, connections, wp-* files, the schema type).
- [ ] **Step 4: Run** `pnpm vitest run tests/lib/queue tests/lib/connectors tests/lib/articles tests/app && pnpm typecheck` — Expected: PASS with no edits to existing assertions.
- [ ] **Step 5: Commit** `refactor(connectors): platform seam for more than one connected platform`

---

### Task 3: GitHub App auth — JWT, installation tokens, user token, webhook signature

**Files:**
- Create: `src/lib/github/app.ts`
- Test: `tests/lib/github/app.test.ts` (generate a throwaway RSA key with `generateKeyPairSync` in the test)

**Interfaces:**
- Consumes: `safeFetch`, `FetchLike`; `deriveSubkey`, `sealWithKey`, `openWithKey`.
- Produces:
  - `githubAppConfig(): { clientId: string; clientSecret: string; privateKeyPem: string; webhookSecret: string; slug: string } | null` — null when any env var is missing; `GITHUB_APP_PRIVATE_KEY` is base64 of the PEM.
  - `appJwt(cfg: { clientId: string; privateKeyPem: string }, now?: Date): string` — RS256, `iss = clientId`, `iat = now − 60 s`, `exp = now + 9 min`.
  - `mintInstallationToken(installationId: number, opts: { repoId: number; write: boolean }, fetch?: FetchLike): Promise<{ token: string; expiresAt: Date }>` — `POST /app/installations/{id}/access_tokens` with `repository_ids: [repoId]` and `permissions` `{ contents: write ? "write" : "read", pull_requests: write ? "write" : "read", metadata: "read" }`; 404 → `ConnectorError` (not transient, `authFailed`); 5xx → transient.
  - `buildAuthorizeUrl(input: { clientId: string; redirectUri: string; state: string; codeChallenge: string }): string`; `pkcePair(): { verifier: string; challenge: string }`.
  - `exchangeCode(input: { code: string; verifier: string; redirectUri: string }, fetch?: FetchLike): Promise<string | null>` — the user access token, or null on any refusal.
  - `sealGithubState(s: { siteId: string; accountId: string; verifier: string; round: number }, now?: number): { cookie: string; nonce: string }`, `openGithubState(cookie: string | undefined, now?: number): GithubState | null` (10 minutes; HKDF info `"hui/github-state"`); `sealUserToken(token: string, bind: { siteId: string; accountId: string }, now?: number): string`, `openUserToken(cookie, bind, now?): string | null` (10 minutes; AAD binds site and account).
  - `verifyWebhookSignature(rawBody: string, header: string | null, secret: string): boolean` — `sha256=` + hex HMAC-SHA256, `timingSafeEqual`, false on any malformed header.

- [ ] **Step 1: Write failing tests**: `the JWT verifies with the public key and has iss, iat 60 s back, exp within 10 minutes`; `the token request names one repository and three permissions`; `a read token asks for no write permission`; `the token never appears in a thrown error`; `state cookie opens only before it expires and not for a tampered value`; `user-token cookie does not open for another site`; `accepts GitHub's documented signature example` (secret `It's a Secret to Everybody`, payload `Hello, World!`, expected `sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17`); `rejects a wrong, missing or sha1 signature`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/github/app.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Check `GET https://api.github.com/versions` once by hand and pin the newest supported version in one constant.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(github): app jwt, installation tokens, connect state and webhook signature`

---

### Task 4: REST client, path guard and the fake GitHub

**Files:**
- Create: `src/lib/github/client.ts`, `tests/helpers/fake-github.ts`
- Test: `tests/lib/github/client.test.ts`

**Interfaces:**
- Consumes: Task 3 `mintInstallationToken`; `ConnectorError`; `GithubContentConfig`.
- Produces:
  - `assertWritablePath(path: string, config: Pick<GithubContentConfig, "contentDir">): void` — throws `ConnectorError` (not transient) per Global Constraints.
  - `gitBlobSha(content: string): string` — sha1 of `blob <byteLength>\0<content>`.
  - `interface RepoRef { installationId: number; repoId: number; repoFullName: string; branch: string }`.
  - `githubClient(repo: RepoRef, config: GithubContentConfig | null, deps?: { fetch?: FetchLike; mint?: typeof mintInstallationToken; now?: () => Date }): GithubClient` — mints lazily, reuses the token until 5 minutes before expiry, re-mints once on a 401.
  - `interface GithubClient`:
    - `repoInfo(): Promise<{ defaultBranch: string; archived: boolean }>`
    - `branchHead(branch: string): Promise<string | null>` (`GET git/ref/heads/{branch}`; 404 → null)
    - `tree(branch: string): Promise<{ entries: { path: string; mode: string; type: string; sha: string; size?: number }[]; truncated: boolean }>`
    - `readFile(path: string, ref: string): Promise<{ text: string; sha: string } | null>` (404 → null; over `MAX_FILE_BYTES`, a directory, or a non-`file` type → `ConnectorError`)
    - `putFile(input: { path: string; text: string; branch: string; message: string; sha?: string }): Promise<{ blobSha: string; commitSha: string }>`
    - `deleteFile(input: { path: string; branch: string; message: string; sha: string }): Promise<"deleted" | "gone">`
    - `createBranch(name: string, fromSha: string): Promise<"created" | "exists">`; `deleteBranch(name: string): Promise<void>` — both refuse names without `HUI_BRANCH_PREFIX`.
    - `openPull(input: { head: string; base: string; title: string; body: string }): Promise<{ number: number; url: string }>` — on 422 looks up `GET pulls?head={owner}:{head}&state=open` and returns that one.
    - `getPull(number: number): Promise<{ state: "open" | "closed"; merged: boolean; headRef: string; baseRef: string } | null>`; `closePull(number: number): Promise<void>`.
  - Error mapping (one function): 5xx / network / timeout → transient; 403 or 429 with `retry-after` or `x-ratelimit-remaining: 0` → transient with `retryAfterMs` (new optional field on `ConnectorError`); 409 → transient; other 403 and 404 on the repo itself → not transient, `authFailed`; 422 → not transient, fixed copy with the status. `putFile` / `deleteFile` call `assertWritablePath` first.
  - `fakeGithub(opts?): { fetch: FetchLike; calls: FakeCall[]; repo: { files(branch): Record<string, string>; branches: string[]; pulls: FakePull[] }; mergePull(n): void; closePull(n): void; protectBranch(name): void; failNext(status, headers?): void }` — implements exactly the endpoints above plus the token, `/user/installations` and `/user/installations/{id}/repositories` endpoints; enforces `sha` on replace (409 on mismatch, 422 when missing) and "reference already exists" (422).

- [ ] **Step 1: Write failing tests**: `refuses paths outside the content directory without calling GitHub` (`../x.md`, `.github/workflows/a.yml`, `package.json`, `content/blog/a.js`, `/abs.md`, `content/blogs/a.md` when the directory is `content/blog`); `gitBlobSha matches git for a known string`; `replace without the current sha is refused`; `409 is transient, 422 is not`; `a rate-limit 403 carries retryAfterMs`; `re-mints once after a 401`; `createBranch refuses a name outside hui/`; `openPull returns the existing pull request when one is already open`; `no token in any error message`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/github/client.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** client and fake.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(github): rest client with path guard and a fake for tests`

---

### Task 5: Front matter, Markdown and file rendering

**Files:**
- Create: `src/lib/github/frontmatter.ts`, `src/lib/github/markdown.ts`, `src/lib/github/files.ts`
- Test: `tests/lib/github/frontmatter.test.ts`, `tests/lib/github/markdown.test.ts`, `tests/lib/github/files.test.ts`

**Interfaces:**
- Consumes: `sanitizeSectionHtml`, `sanitizePlainText`, `sanitizeSlug`; cheerio; `GithubContentConfig`.
- Produces:
  - `splitFrontmatter(text: string): { syntax: "yaml" | "toml"; start: number; end: number; body: string } | null` (offsets of the block between delimiters; BOM and CRLF tolerated).
  - `readKey(text: string, key: string): { ok: true; value: string | null } | { ok: false; reason: string }` — top-level, single-line scalar only (plain, single- or double-quoted YAML; basic or literal TOML string); absent → `value: null`; block scalars, anchors, flow collections, a duplicate key or a nested path → `ok: false` with `GITHUB_COPY.frontmatterUnsafe`.
  - `writeKey(text: string, key: string, value: string | null): string | null` — replaces that line with `key: "<JSON-escaped>"` (TOML: `key = "<escaped>"`), inserts before the closing delimiter when absent, removes the line for `null`; keeps the file's line ending; null when `readKey` is not ok or there is no front matter.
  - `listKeys(text: string): { key: string; value: string | null }[]` (top-level; value null when not a simple scalar) for detection.
  - `htmlToMarkdown(html: string, opts: { mdx: boolean }): string` — handles exactly `p, h2, h3, ul, ol, li, strong, em, a[href]` (nested lists included), any other element becomes its text; escapes Markdown control characters in text; with `mdx` also escapes `{`, `}`, `<`.
  - `articlePath(config: GithubContentConfig, a: { slug: string; date: Date }): string` (tokens `{slug}`, `{date}` = `YYYY-MM-DD`, `{year}`, `{month}`, `{ext}`).
  - `renderArticleFile(config: GithubContentConfig, a: { title: string; description: string; slug: string; date: Date; draft: boolean; html: string }): { path: string; text: string }` — front matter in the config's syntax and key names, `extra` keys verbatim, every string value JSON-quoted, then a blank line and the Markdown body, final newline.
  - `slugFromPath(config, path: string): string | null`; `urlForSlug(config, siteUrl: string, slug: string): string | null`.

- [ ] **Step 1: Write failing tests**: `changes one line and nothing else` (CRLF file, quoted and unquoted values, a body that contains `title:`); `inserts a missing description before the closing delimiter`; `null removes the line and restores the original bytes`; `refuses a block scalar, a duplicate key and a file without front matter`; `TOML front matter round-trips`; `a value with quotes, a colon and a hash is quoted safely`; `markdown for each allowed tag`; `nested list`; `mdx escapes braces and angle brackets` (`<p>Use {props} and a < b</p>`); `a script tag that slipped through becomes text, never markup`; `Jekyll pattern gives _posts/2026-12-15-my-post.md`; `rendered file starts with the delimiter and parses back to the same title and description`; `draftPolarity published writes published: false for a draft`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/github` — Expected: FAIL for the new files.
- [ ] **Step 3: Implement** (splice by offsets; never re-serialize a customer's front matter).
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(github): front-matter edits, html to markdown and article files`

---

### Task 6: Detecting and validating content settings

**Files:**
- Create: `src/lib/github/detect.ts`, `src/lib/github/config.ts`, `tests/fixtures/github/` (small trees for astro, hugo, jekyll, eleventy, next-mdx, docusaurus, empty)
- Test: `tests/lib/github/detect.test.ts`, `tests/lib/github/config.test.ts`

**Interfaces:**
- Consumes: Task 4 `GithubClient.tree` / `readFile`; Task 5 `listKeys`, `splitFrontmatter`, `slugFromPath`.
- Produces:
  - `detectContentConfig(client: GithubClient, branch: string, crawledUrls: string[]): Promise<{ config: GithubContentConfig; confidence: "high" | "low"; notes: string[] }>` — one `tree` call and at most 3 `readFile` calls; framework from root files; content directory from the framework's usual folders, else the folder with the most front-mattered `.md`/`.mdx` files; filename pattern from existing names; key names from `title` / `description|excerpt|summary` / `date|pubDate|publishDate|published_at` / `slug` / `draft|published`; `extra` = keys with one identical simple value in every sample (never the mapped keys); `seoTitleKey` only from `seoTitle|seo_title|metaTitle|meta_title`; `urlPattern` from the crawled URL whose last segment equals a sampled file's slug; a truncated tree or no Markdown at all → framework defaults with `confidence: "low"`.
  - `validateContentConfig(input: unknown): { ok: true; config: GithubContentConfig } | { ok: false; error: string }` (zod; rules from the spec §3; key names match `^[A-Za-z_][A-Za-z0-9_-]{0,40}$`; `extra` at most 10 keys, values ≤ 200 chars, plain text).
  - `capabilitiesForConfig(config: GithubContentConfig): ChangeType[]` — `meta_description` when `descriptionKey`, `seo_title` when `seoTitleKey`.
  - `previewArticle(config: GithubContentConfig, siteUrl: string): { path: string; text: string; url: string | null }` — `renderArticleFile` on a fixed sample.

- [ ] **Step 1: Write failing tests**: one per fixture (`astro → src/content/blog, mdx, {slug}.{ext}, pubDate`, `jekyll → _posts, {date}-{slug}.{ext}, extra layout: post`, `hugo → content/posts, toml`, …); `an empty repo gets framework defaults with low confidence`; `uses at most four requests`; `plain title is never chosen as the SEO title key`; `validate refuses .github, .., an empty directory and a pattern without {slug}`; `preview text equals renderArticleFile`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/github/detect.test.ts tests/lib/github/config.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(github): detect and validate where articles live`

---

### Task 7: Connect flow — actions, callback, repo choice, Settings card

**Files:**
- Create: `src/lib/github/connections.ts`, `src/app/api/github/callback/route.ts`, `src/components/site/github-card.tsx`, `src/components/site/github-config-form.tsx`
- Modify: `src/app/(app)/sites/[siteId]/settings/actions.ts`, `src/components/site/connection-card.tsx`, `src/components/site/settings-content.tsx`, `src/lib/connectors/connections.ts` (`connectWordPress` refuses while GitHub is active)
- Test: `tests/lib/github/connections.test.ts`, `tests/app/github-callback.test.ts`, `tests/app/settings-actions.test.ts` (extend), `tests/components/github-card.test.tsx`

**Interfaces:**
- Consumes: Tasks 1, 3, 4, 6; `getSessionUser`, `getOwnedSite`, `getAccountEntitlement`, `hasPaidAccess`, `safeEqual`; `page_snapshots` URLs for detection.
- Produces (`connections.ts`):
  - `listConnectableRepos(userToken: string, fetch?: FetchLike): Promise<{ installationId: number; repoId: number; fullName: string; defaultBranch: string }[]>` — `GET /user/installations`, then each installation's repositories; only `permissions.push === true`; capped at 300.
  - `connectGithub(db: Db, input: { siteId: string; userId: string; userToken: string; installationId: number; repoId: number; branch: string }, fetch?: FetchLike): Promise<{ ok: true } | { ok: false; error: string }>` — re-lists with the user token and requires the exact (installation, repo) pair with push; refuses while the site has an `active` WordPress connection; checks the branch exists; stores the row (`config` null); runs `detectContentConfig` and stores the proposal unconfirmed.
  - `saveGithubConfig(db: Db, siteId: string, input: unknown, opts: { publishMode: PublishMode; unpublishMode: UnpublishMode }): Promise<{ ok: true } | { ok: false; error: string }>` — `validateContentConfig`, sets `configConfirmedAt`; `unpublishMode: "draft"` only with a `draftKey`.
  - `disconnectGithub(db, siteId): Promise<void>` (status `disconnected`, config kept for a reconnect); `getGithubSummary(db, siteId): Promise<GithubSummary | null>` (repo, branch, modes, config, confirmed, status, last error, capabilities; nothing secret exists to leave out); `markGithubError(db, siteId, message): Promise<void>`; `refreshGithubConnection(db, siteId, fetch?): Promise<void>` (repo reachable, branch exists, not archived).
- Produces (actions, all `requirePaidOwner`): `startGithubConnect(siteId)` → sets the state cookie, redirects to `buildAuthorizeUrl`; `chooseGithubRepo(siteId, _prev, formData)`; `confirmGithubConfig(siteId, _prev, formData)`; `redetectGithubConfig(siteId)`; `disconnectGithubAction(siteId)`.
- Produces (route) `GET /api/github/callback`: signed-out → sign-in; no valid state cookie → Settings with the expired copy; `state` query must equal the cookie's nonce (`safeEqual`) when a `code` is present; `code` → `exchangeCode` → `listConnectableRepos`; no installations → redirect to `https://github.com/apps/{slug}/installations/new` with `round + 1` (stop at 2 with "Install the HUI app on GitHub, then press Connect GitHub again."); no `code` (back from the install page) → restart at authorize; repos found → set the sealed user-token cookie (path `/sites/{siteId}/settings`), clear the state cookie, 303 to `/sites/{siteId}/settings?github=pick`. Never reads `installation_id`. Every response `cache-control: no-store`, `referrer-policy: no-referrer`.
- Card states: not configured in env → nothing; manual → "Connect GitHub" with "For sites built from Markdown files in a GitHub repo. HUI can only add and edit files in your articles folder."; pick → repo and branch selects; unconfirmed → the settings form with the live preview (path + file text) and Confirm; active → repo, branch, mode switch with "Approved articles go live without a second check on GitHub." under Direct commit, what HUI can change, Re-detect, Disconnect; error → the stored message and Connect again.

- [ ] **Step 1: Write failing tests**: `ignores a spoofed installation_id` (callback called with a valid session and state but `installation_id=999` and no code → no row, no token request); `refuses a repo the user cannot push to` (form posts a repo id GitHub lists with `push: false`); `refuses a repo id GitHub does not list for this user`; `mismatched state is refused`; `user-token cookie from another site does not work`; `refused while WordPress is connected` and the reverse; `no installations sends the owner to the install page once, then stops`; `connect stores an unconfirmed detected config and the site still uses the manual connector`; `confirm validates and activates`; actions reject signed-out, non-owner (404) and unpaid; `the card never renders a token`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/github/connections.test.ts tests/app/github-callback.test.ts tests/app/settings-actions.test.ts tests/components/github-card.test.tsx` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — Expected: PASS; `pnpm typecheck` clean.
- [ ] **Step 5: Commit** `feat(github): connect a site to a repo and confirm its content settings`

---

### Task 8: GitHub connector for typed fixes, registry, waiting-for-merge in apply and undo

**Files:**
- Create: `src/lib/connectors/github.ts`
- Modify: `src/lib/connectors/registry.ts`, `src/lib/queue/apply.ts`, `src/lib/queue/propose.ts` (refresh the GitHub connection before a proposal run, as it does for WordPress), `src/trigger/change-item.ts` (honour `retryAfterMs`), `src/lib/dashboard/queue.ts`, `src/components/site/queue-item.tsx`, `src/components/site/auto-switches.tsx` (capabilities source)
- Test: `tests/lib/connectors/github.test.ts`, `tests/lib/queue/apply-github.test.ts`, `tests/components/queue-item.test.tsx` (extend)

**Interfaces:**
- Consumes: Tasks 2, 4, 5, 6, 7.
- Produces:
  - `githubConnector(conn: { repo: RepoRef; config: GithubContentConfig; publishMode: PublishMode; siteUrl: string }, deps?: { fetch?: FetchLike; openFixesPr?: number | null }): Connector` with `platform: "github"`.
    - `supports(type, target)`: type in `capabilitiesForConfig(config)` and `target.objectType === "file"` with a `repoPath` that passes `assertWritablePath`.
    - `resolve(url)`: same site, fits `urlPattern`, exactly one file in the tree with that slug → `{ url, objectType: "file", objectId: null, repoPath }`; else `{ url, objectType: null, objectId: null }`. The tree is read once per connector instance.
    - `read(type, target)`: `readFile(repoPath, branch)` → `readKey` for the mapped key; missing file → `{ ok: false, transient: false }`.
    - `write(type, target, value)`: **commit mode** — `readFile` on the branch, `writeKey`, `putFile` with that `sha` on the branch. **Pull-request mode** — the working branch is the open fixes pull request's head (`hui/fixes-<n>`) or a new one from the branch head; read the file there, `writeKey`, `putFile` with `sha`, `openPull` when none is open; returns `{ note: null, pending: { prNumber, prUrl } }`.
  - `connectorForSite(db, siteId, fetch?)`: an `active`, confirmed `github_connections` row → `githubConnector` (with the site's open fixes pull-request number, read from `change_items`); else the existing WordPress-or-manual logic.
  - `applyItem`: when `write` returns `pending` → stores `preChangeValue`, `githubPrNumber`, `githubPending: "apply"`, keeps `status: "approved"` and the claim, returns `"awaiting_merge"`; the read-back is skipped. `undoItem`: `pending` → `githubPending: "undo"`, stays `applied`, returns `"awaiting_merge"`. `abandonChangeItem` leaves rows with a `githubPrNumber` alone. Rejecting an item that is in a pull request is refused with "This fix is in pull request #N. Close the pull request on GitHub to send its fixes back here."
  - Queue item: `approved` + pull request → "In pull request #N. Merge it on GitHub." with the link; `applied` + pending undo → "Undo is in pull request #N."

- [ ] **Step 1: Write failing tests**: `resolve maps a crawled URL to exactly one file and leaves two candidates unmapped`; `supports only the mapped keys on file targets`; `commit mode: read, write, read back → applied` (through the real `applyItem` and `fakeGithub`); `owner edit before approval marks the item stale` (no PUT in `calls`); `409 on the blob sha is transient`; `pull-request mode opens one pull request and a second fix adds a commit to it`; `apply returns awaiting_merge and keeps the item approved`; `undo in commit mode writes the old value back`; `an unconfirmed or errored connection gives the manual connector`; `403 not accessible fails the item and marks the connection`; `protected branch refusal shows the switch-to-pull-requests copy`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/connectors/github.test.ts tests/lib/queue/apply-github.test.ts tests/components/queue-item.test.tsx` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm vitest run tests/lib/connectors tests/lib/queue tests/components && pnpm typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(github): front-matter fixes through the review queue`

---

### Task 9: Publishing and unpublishing articles to GitHub

**Files:**
- Create: `src/lib/articles/publish-github.ts`
- Modify: `src/trigger/publish-article.ts` (dispatch by `connector.platform`; `retryAfterMs`), `src/lib/articles/publish.ts` (`reapStuckPublishing` skips rows with `github_pr_number`; `markPublishedManually` / `markUnpublishedManually` also require `github_path is null`), `src/lib/articles/copy.ts`, `src/lib/dashboard/article.ts`, `src/components/site/article-review.tsx`, `src/components/site/article-status.tsx`, `src/app/(app)/sites/[siteId]/articles/[articleId]/actions.ts`
- Test: `tests/lib/articles/publish-github.test.ts`, `tests/lib/articles/publish.test.ts` (extend), `tests/app/article-actions.test.ts` (extend), `tests/components/article-review.test.tsx`

**Interfaces:**
- Consumes: Tasks 4, 5, 7; `startPublishing` (unchanged); `sanitizeSectionHtml`.
- Produces:
  - `publishArticleToGithub(db: Db, articleId: string, gh: { client: GithubClient; repo: RepoRef; config: GithubContentConfig; publishMode: PublishMode }, now?: Date): Promise<"published" | "awaiting_merge" | "failed">` — only from `publishing`; incomplete article → `ready` with the existing `incomplete` copy; `renderArticleFile` (draft from `sites.articlePublishStatus` when a draft key exists); **adopt or refuse**: file at the path on the target branch with `sha === gitBlobSha(text)` → adopt, different → `ready` with `GITHUB_COPY.fileExists(path)`; **commit** → `putFile` on the branch → `published` with `githubPath`, `githubBlobSha`; **pr** → `createBranch("hui/article-<slug>")` (`exists` is fine), same adopt check on that branch, `putFile`, `openPull` (title `Add article: <title>`, body = one line + the HUI article link) → stays `publishing` with `githubBranch`, `githubPrNumber`, `githubPrUrl`, `githubPending: "publish"`. Non-transient refusal → `ready` with fixed copy; transient → thrown.
  - `unpublishArticleFromGithub(db, articleId, gh, now?): Promise<"unpublished" | "awaiting_merge" | "was_gone" | "failed">` — `publishing` with an open pull request → `closePull`, `deleteBranch`, `ready`, GitHub fields cleared; `published`: file missing on the branch → `was_gone` (`ready`, `GITHUB_COPY.fileGone`); `unpublishMode: "delete"` → `deleteFile` with the **current** sha (note `GITHUB_COPY.editedSince` when it differs from `githubBlobSha`); `"draft"` → `writeKey(draftKey)`; commit mode → `ready`; pr mode → branch `hui/remove-<slug>`, the same change there, `openPull` → stays `published` with `githubPending: "unpublish"`.
  - `abandonPublish` leaves an article with a pull request alone.
  - Article view: `platform: "github"` shows Approve; `publishing` + pull request shows "Pull request open. Merge it on GitHub to publish." with the link and a Cancel button (= unpublish path above); `published` shows the repo path, the live URL from `urlForSlug` when known, and "Merged into `<branch>`. Your host deploys it."; no category picker and no Retry meta on GitHub sites (the description is in the file).

- [ ] **Step 1: Write failing tests**: `commit mode creates one file inside the content directory and marks published`; `pull-request mode creates the branch, the file and the pull request and stays publishing`; `adopts the file an earlier attempt committed` (run twice: one PUT, one branch, one pull request in `calls`); `refuses to overwrite a different file at the path`; `the reaper leaves an article with a pull request alone`; `cancel closes the pull request and deletes only the hui/ branch`; `unpublish in commit mode deletes with the current sha and notes an owner edit`; `unpublish of a file already removed says so`; `draft mode sets the flag when the site has a draft key`; `the mdx body has escaped braces`; `commit message and pull-request body do not contain the article body`; `a GitHub site with an unconfirmed config falls back to Copy / Mark as published`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/articles tests/app/article-actions.test.ts tests/components/article-review.test.tsx` — Expected: FAIL for the new tests.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — Expected: PASS; `pnpm typecheck` clean.
- [ ] **Step 5: Commit** `feat(github): publish and unpublish articles as files`

---

### Task 10: Webhook, pull-request sync, daily re-check

**Files:**
- Create: `src/lib/github/sync.ts`, `src/lib/github/webhook.ts`, `src/app/api/github/webhook/route.ts`, `src/trigger/github-sync.ts`, `src/lib/github/enqueue.ts`
- Modify: `src/trigger/daily-run.ts` (call `reconcileGithub` after the run; failures logged by name, never fail the run), `src/lib/daily/prune.ts` (`github_events` older than 30 days)
- Test: `tests/lib/github/sync.test.ts`, `tests/lib/github/webhook.test.ts`, `tests/app/api/github-webhook.test.ts`, `tests/lib/daily/prune.test.ts` (extend)

**Interfaces:**
- Consumes: Tasks 1, 3, 4, 5, 7; `normalizeValue`.
- Produces:
  - `syncPullRequest(db: Db, siteId: string, prNumber: number, client: GithubClient, now?: Date): Promise<"open" | "merged" | "closed" | "unknown">` — `getPull`; **open** → nothing. **Merged**: article `publish` → file at `githubPath` on the branch exists → `published` (store its sha, clear pending) else `ready` with a note; article `unpublish` → file gone (or draft flag set) → `ready`, fields cleared; items `apply` → `read` the value on the branch: equals the proposal → `applied` (`appliedValue`, `appliedAt`), else `failed` with "Merged, but `<branch>` has a different value." + the live value; items `undo` → equals `preChangeValue` → `rolled_back`, else stays `applied` with a note. **Closed unmerged**: article `publish` → `ready` + `GITHUB_COPY.prClosed`, `deleteBranch`; article `unpublish` → stays `published` + note; items `apply` → `pending` (approval cleared, claim released) + note; items `undo` → stays `applied` + note. Every update is guarded on the pull-request number it expects.
  - `reconcileGithub(db: Db, siteId: string, fetch?: FetchLike): Promise<number>` — `refreshGithubConnection`, then `syncPullRequest` for each distinct open HUI pull request of the site (at most 20).
  - `handleGithubEvent(db: Db, e: { deliveryId: string; event: string; payload: unknown }, deps: { enqueueSync: (siteId: string, prNumber: number) => Promise<void> }): Promise<"handled" | "duplicate" | "ignored">` — inserts `github_events` first (conflict → `duplicate`); table per spec §7; payload fields read defensively (`installation.id`, `action`, `repositories_removed[].id`, `repository.id`, `repository.full_name`, `number`); a `pull_request` `closed` whose (`repository.id`, `number`) matches no HUI row → `ignored`.
  - Route `POST /api/github/webhook`: no config → 500 `not_configured`; `await req.text()`; `verifyWebhookSignature` fails → 400 before `JSON.parse`; missing `X-GitHub-Delivery` / `X-GitHub-Event` → 400; handler error → 500 (GitHub can be asked to redeliver; the event row is rolled back); else 200 `{ received: true }`. Logs event name and delivery id only.
  - Task `github-sync` (payload `{ siteId: string; prNumber: number }`, queue `github-sync`, `concurrencyKey` siteId, `maxAttempts` 3); `enqueueGithubSync(siteId, prNumber)` with idempotency key `ghsync:{siteId}:{prNumber}:{deliveryId}`.

- [ ] **Step 1: Write failing tests**: `rejects a bad signature before parsing` (body is not JSON; still 400, no DB write); `a redelivery is handled once`; `installation deleted disconnects every site on it`; `suspend then unsuspend`; `repository removed from the installation marks the site error`; `rename updates the stored full name`; `a pull request HUI does not know is ignored`; `merged article becomes published`; `merged but file missing goes back to ready`; `closed without merging returns the article to ready and deletes the branch`; `merged fixes become applied one by one`; `merged but different value fails the item`; `closed fixes pull request returns its items to pending`; `merged undo becomes rolled_back`; `reconcile syncs at most 20 and survives a GitHub 500`; `events older than 30 days are pruned`.
- [ ] **Step 2: Run** `pnpm vitest run tests/lib/github/sync.test.ts tests/lib/github/webhook.test.ts tests/app/api/github-webhook.test.ts tests/lib/daily` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(github): webhook and pull-request sync`

---

### Task 11: Privacy copy, runbook, full check

**Files:**
- Modify: `src/app/privacy/page.tsx` (GitHub named: what HUI reads — file names and the front matter of up to 3 files in the chosen repo; what it writes — approved article files and approved front-matter lines; no token stored; removed by uninstalling the app), `docs/runbook-deploy.md` (new "Plan 12 deploy (GitHub connector)" section), `tests/next-config-headers.test.ts` only if CSP/connect rules need `api.github.com` (server-side fetches normally do not)
- Test: `tests/app/privacy.test.tsx` (or the existing privacy test) — `names GitHub and says no token is stored`

**Runbook content:** registering the App (name, permissions Contents RW / Pull requests RW / Metadata R, events Pull request + Repository, callback and setup URL, Redirect on update on, user authorization during installation **off**, webhook URL and secret, "Any account" can install); generating the private key and storing it base64 in Vercel and Trigger env by piping (never echoed); migration number; deploy order; how to redeliver a webhook; how to rotate the private key and the webhook secret.

- [ ] **Step 1: Write the failing privacy test.** **Step 2: Run** — FAIL. **Step 3: Implement** copy and runbook.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm lint && pnpm test` — Expected: PASS.
- [ ] **Step 5: Commit** `docs(github): privacy copy and deploy runbook`

---

### Task 12: Deploy and dogfood (controller + Edmond)

- [ ] **Step 1 (Edmond):** approve the spec's Open decisions; register the GitHub App per the runbook; set the five env vars on Vercel and Trigger.
- [ ] **Step 2 (Edmond's OK):** migration on Neon → worker deploy → merge to main.
- [ ] **Step 3:** On a throwaway Astro repo with a deploy host: connect, check the detected settings and preview, confirm. Publish one article by pull request (check the preview build, merge, article becomes `published`, page is live), then Unpublish. Switch to direct commit and repeat. Record the HTTP status GitHub returns for a direct commit to a protected branch and confirm the fixed copy shows.
- [ ] **Step 4:** One `meta_description` fix: approve → pull request → merge → `applied`; Undo → merged → `rolled_back`. One stale case (edit the file on GitHub between Propose and Approve). Auto switches stay off.
- [ ] **Step 5:** Uninstall the app from the test account → the site shows disconnected within a minute. Redeliver one webhook from the App's Advanced page → handled once.
- [ ] **Step 6:** Repeat detection only (no publish) on small Hugo, Jekyll and Next.js MDX repos; record what needed a manual edit in the runbook.
- [ ] **Step 7 (separate decision):** huiformula.com has no Markdown blog folder today; connecting it waits for a `content/blog` route in this app (spec Open decision 9).
