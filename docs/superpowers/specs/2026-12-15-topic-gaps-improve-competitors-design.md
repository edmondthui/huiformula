# Topic gaps, "improve this page" suggestions, post rewrites and competitor-inspired topics: design

Date: 2026-12-15. Status: ready for Edmond's approval (builder check done).
Builds on: `2026-12-14-article-topics-intent-design.md` (topics), `2026-12-15-article-writer-interview-design.md` (writer), `2026-12-13-hui-dashboard-queue-connectors-design.md` (change queue).

## Intent and the why

Edmond's request: when HUI suggests articles, check whether the site already has an article on it first. Suggest new articles **only for real gaps**. When an article already exists and could do better, suggest **improving it** instead of writing a second article that competes with it (two pages on one query split rankings: cannibalization).

Two additions from the same conversation:

1. An accepted improvement is carried out by HUI: the writer **rewrites the existing post** and, once the owner approves, HUI replaces it on WordPress, with undo (Edmond chose this over a to-do card).
2. When the owner has listed **competitors**, HUI uses their articles as inspiration: topics where HUI can write a better version of a competitor's article, and the suggestion says so ("can beat competitor.com/their-article").

## What exists today (and why it falls short)

- `src/lib/topics/suggest.ts` gives the AI at most **40 crawled pages, shortest URLs first** (homepage, product and category pages win; most blog posts are never shown). The prompt says "don't suggest what a page covers", but the only code check is an exact match of the topic query against page titles/H1s.
- GSC rows carry `page`, but `underRankingQueries` drops it, so a query where an existing post ranks 14th comes back as a **new** article: the duplicate Edmond wants gone.
- The writer (`src/lib/articles/*`) only creates new posts (`createPost`). The change queue (`src/lib/queue/*`, `change_items`) applies per-section edits with a stale check, keeps `pre_change_value`, and supports undo (`rolled_back`), but has no whole-post change.
- HUI has no notion of a site's competitors and no SERP data.

## Goals

- Every AI topic is either **new** (a gap: no existing page covers it) or **improve** (names the one existing page that covers it).
- The decision "is this covered?" is checked in code against real data, not taken on the AI's word.
- Accepting an improve topic leads to a full rewrite of that page by the writer (same brief → draft → humanize → self-review → SEO pass, same voice), reviewed on the article page next to the current version.
- Approving a rewrite publishes it through the change queue as one **Post rewrite** item: stale check, old content kept, Undo.
- Owners can list up to 5 competitor sites. Topic runs read their articles; a topic may cite one competitor article it can beat, with a link, and the writer's brief uses that article's outline as the bar to clear.

## Non-goals

- SERP or keyword-volume data (Semrush, DataForSEO, …). Competitors are owner-entered only (Edmond, 2026-12-15).
- AI-proposed competitor lists (possible later as one-tap suggestions; not now).
- Changing a rewritten post's URL/slug. Rewrites never move a page.
- Merging or redirecting duplicate existing pages (a later "consolidate" suggestion).
- Rewrites on sites without a content connector that can read and write post content (today: manual-mode sites). Improve suggestions still appear there, with a hint to connect the site (Edmond, 2026-12-15).
- Building the Shopify or GitHub connectors. This work only makes sure everything it adds fits them (see "Platform-neutral by design").

## Anti-goals

- Suggesting a new article for a query the site already ranks for with a page, or that an existing page's title/H1 already targets.
- Copying competitor text. Competitor pages feed outline, headings and length only; their body text never reaches the writer's draft prompt.
- Citing a competitor URL HUI did not actually fetch (no invented links).
- Overwriting a post the owner edited after HUI drafted the rewrite.
- Crawling competitors in a way that ignores their robots.txt or hammers them.
- Anything reaching the live site without the owner approving it (rewrites are never auto-applied: add `post_rewrite` to `NEVER_AUTO`).

## Constraints from the existing code

- AI calls go through `runAiStep` on the owner's key with the monthly-cap check (`monthlyTokensCommitted`); logs carry error names only.
- External fetches go through `safeFetch` / `crawlSite` (private-address blocking, robots, byte caps). Sitemaps via `loadSitemaps`.
- AI output is untrusted: `sanitizePlainText`, length limits, one bad item drops only itself; prompt inputs are clipped and stripped of angle brackets (see `topics/prompts.ts`).
- Change application rules in `src/lib/queue/apply.ts` (stale check via `normalizeValue`, transient vs permanent errors, claim handling) apply unchanged to the new type.

## Approaches considered (for the rewrite)

1. **Rewrite as ordinary change-queue items** (section rewrites, FAQ, links). Reuses everything, but can't add/reorder sections or restructure, so it can't produce a better article than a competitor's. Rejected.
2. **Rewrite as an article, published by overwriting the post directly.** Full quality, but publish has no stale check or undo; both would be rebuilt. Rejected.
3. **Rewrite as an article; publish goes through the change queue as one whole-post `post_rewrite` item. Chosen by Edmond.** Writer and article page for drafting and review; queue for the stale check, kept old content and Undo. Costs one change type and one connector write.

Competitor source: owner-entered list (A) chosen by Edmond over AI-proposed (B) and paid SERP data (C).

Improve targets: only articles and plain pages; when the ranking page is a home, product, category/collection or other non-article page, the idea becomes a **new** article that supports and links to that page (Edmond, 2026-12-15).

Order (Claude's call, stated to Edmond): 1) gap detection + improve suggestions, 2) rewrites, 3) competitors. Each ships on its own.

## Design

### Part 1: gap detection and improve suggestions

**Context the topic AI sees** (`buildTopicContext`):

- **Pages:** all live crawled pages from the latest snapshot run (up to the crawl's 100), not 40. Blog-like URLs first (reuse the `BLOG_LIKE` rule from `articles/voice.ts`, moved somewhere shared), each as `url | title | h1 | first few h2s`. Each line is clipped; the list has a character cap so the prompt stays bounded (the run budget `TOPICS_TOKEN_BUDGET` may rise; builder sizes it).
- **Sitemap-only URLs:** URLs in the site's sitemap that the crawl didn't reach, as bare paths (the slug is often the topic), capped. They count as "existing" for dedupe by slug.
- **GSC queries with their page:** for each query, the best-ranking page and its position, impressions. Two lists: queries ranking below page one *with a page* (improve candidates), and queries with impressions but no clear page (gap candidates).

**AI output per topic** gains `kind: "new" | "improve"` and `existingUrl` (required for improve). Prompt rules: improve only when a listed page already covers the query; new only for gaps.

**Code checks after the AI** (`validateTopics`), in order:

1. `existingUrl` must be one of the listed pages (normalized URL compare); otherwise an improve topic is dropped.
2. A **new** topic is turned into **improve** for page P when: GSC shows P ranking for the same query key; or P's title/H1/slug query key equals the topic's query key. (Turned, not dropped: the idea is still useful, aimed at the right page.)
3. **Only articles and plain pages can be improve targets** (Edmond). Each page gets a platform-neutral `pageKind` (see below). When P is `home`, `product`, `collection` or `other`, an improve topic for P becomes a **new** topic with `supports_url = P`: the article targets the informational side of the query and links to P, and the reason says so. The writer's brief gets P as a required internal link.
4. Two improve topics for the same page: keep the first (one open improvement per page).
5. Existing dedupe stays (existing topic query keys, earlier topics in the batch).

**Data:** `article_topics` gains `kind` (`new` | `improve`, default `new`), `target_url` (null for new) and `supports_url` (a non-article page a new topic should link to and support; null otherwise). A partial unique index allows one not-rejected improve topic per `(site_id, target_url)`. Manual topics stay `new` (owner may later pick "improve page…"; builder's call whether that ships now).

**UI:** the topic row shows a kind badge ("New article" / "Improve page") and, for improve, the page's path as a link and its current GSC position when known. Filter by kind beside the intent filter.

### Part 2: rewriting an existing post

**Article:** `articles` gains `kind` (`new` | `revise`, from the topic), `target_url`, the connector's target (the resolved `ChangeTarget`, kept as JSON so Shopify/GitHub ids fit), `target_page_kind`, and `base_content` / `base_version` (from `readContent` when drafting started) plus `base_title`.

**Drafting:** accepting an improve topic creates a `revise` article. Before writing, HUI resolves the URL through the connector (`resolve`) and reads the post's raw content (`readContent`, see Platform-neutral by design). That content, the topic's reason, the GSC query/position and (part 3) any competitor outline go into the brief. The writer keeps what works in the post (facts, the owner's own stories, internal links, images) and fills the gaps; prompts say so explicitly. Interview step: offered as for new articles (builder's call to default it to skipped for revise). Only `article` and `page` kinds can be revised.

**Review:** the article page shows the rewrite beside the current post (side by side or toggle; builder's call), with a short "what changed" list from the self-review step.

**Publish = queue a change.** Approving a `revise` article creates one `change_items` row:

- `type: "post_rewrite"` (new `ChangeType`, label "Post rewrite"; in `NEVER_AUTO`; page-level type in the WordPress connector).
- `target`: the resolved post/page; `current_value`: `base_content`; `proposed_value`: the new HTML (sanitized as published articles are).
- The queue's normal flow then applies it: stale check reads live content and compares to `current_value`; a mismatch marks it stale ("The post changed since HUI drafted this rewrite. Rebuild it to start from the current version."). Undo restores `pre_change_value` with the usual check that HUI's version is still live.
- The article's status mirrors the item: `publishing` while queued/applying, `published` once applied, back to `ready` on failure/stale/rolled back.
- Title, slug and categories are not changed by the rewrite (Claude's call: the URL must not move, and the post title is often the H1 the page ranks with). A better SEO title or meta description, when the writer proposes one, is queued as separate `seo_title` / `meta_description` items, so each can be approved or undone alone.
- Sites whose connector can't read and write post content (today: manual mode): no rewrite. The improve topic shows "Connect your site so HUI can rewrite this page" in place of Accept-to-rewrite (Edmond). The owner can still reject it, or keep it as a note.

**Keeping media and block markup (Claude's call, from the builder check).** The article sanitizer (`connectors/sanitize.ts`) strips `img`, embeds and HTML comments (Gutenberg block delimiters), so it can't be used as is. Instead:

- Before the writer sees the post, HUI swaps every piece it must not touch (images, figures, galleries, embeds/iframes, tables, shortcodes, and any non-text Gutenberg block with its delimiters) for a numbered token such as `[[keep:3]]`, kept server-side.
- The writer may move tokens but must place each exactly once. Code checks this; a missing or duplicated token fails the draft step (retry once, then fail with plain copy). No AI-written HTML ever adds media.
- The writer's own HTML passes the existing article sanitizer. The tokens are then swapped back for the original markup. When the post uses blocks, new text is wrapped as `core/paragraph`, `core/heading` and `core/list` blocks so the post stays a block post.
- Posts HUI can't rewrite safely are refused before drafting: page-builder content (Elementor, Divi, WPBakery markers, or raw content much shorter than the rendered page) and posts that are mostly tokens. See the open question on what such a topic shows.

**Other queue items on the same page (Claude's call, from the builder check).** The stale check compares the whole post, so section edits and a rewrite collide:

- While a page has an open rewrite (a revise article from accepted until applied, rejected or discarded), the proposer and auto-apply skip section-level changes for that page.
- When the rewrite is queued, pending section items for that page are rejected with the note "Replaced by the post rewrite."
- A rewrite that still goes stale shows Rebuild, which redrafts from the live post.

**Cap:** a rewrite counts toward the monthly article cap like a new article (Claude's call; see open questions).

### Part 3: competitors

**Data:** `site_competitors` (`site_id`, `domain`, `url`, `created_at`), max 5 per site, owner-entered in site settings (validated as a public http(s) site, not the site itself). `competitor_pages` (`competitor_id`, `url`, `title`, `h1`, `h2s` (capped), `word_count`, `fetched_at`): a cache, refreshed when older than 7 days.

**Fetching** (inside the topics run, before the AI call): per competitor, load sitemaps, keep blog-like URLs, take the newest/most-linked up to a cap (e.g. 30 per competitor), fetch each with `safeFetch` honoring robots.txt, low concurrency and a delay, and store title/H1/H2s/word count only. No AI tokens spent on fetching. A competitor that can't be read is skipped and shown as "couldn't read" in settings.

**Prompt:** a `<competitors>` block lists each competitor's articles (url | title | h2s | words), marked untrusted like the other blocks. A topic may return `beatsUrl`: a competitor article it can beat, and the reason says how (e.g. "covers setup but skips troubleshooting").

**Checks:** `beatsUrl` must be a URL in `competitor_pages`; otherwise it is cleared (the topic stays). Gap rules from part 1 still apply: a competitor topic the site already covers becomes improve for that page, keeping the `beatsUrl`.

**Data on topics:** `article_topics.beats_url` (nullable).

**UI:** the topic row shows "Can beat: competitor.com/path" as a link under the reason.

**Writer:** when a topic has `beats_url`, the brief includes that article's title, H2 outline and word count with the instruction to cover what it covers, add what it misses, and not copy it. Competitor body text is never sent to the writer.

### Platform-neutral by design (Shopify and GitHub later)

Edmond plans Shopify and GitHub integrations. Nothing this work adds may assume WordPress. Concretely:

- **Page kinds, not WordPress types.** A neutral `pageKind`: `article`, `page`, `product`, `collection`, `home` or `other`. It is decided from the URL first, so it works before any connector exists: `/blog/`, `/blogs/` (Shopify: `/blogs/<blog>/<handle>`), `/news/`, `/articles/`, `/posts/` and dated paths count as articles. `/pages/` counts as a page, `/products/` as a product, `/collections/`, `/category/`, `/product-category/` as collections, and the site root as home. A connector's `resolve` may correct it (WordPress post/page/product; Shopify article/page/product/collection; GitHub: by content folder). Also widen the shared `BLOG_LIKE` rule to match `/blogs/`. Today it misses Shopify blog URLs.
- **Content format on the connector.** A connector that can rewrite says so through `supports("post_rewrite", target)` and offers `readContent(target)` → `{ format: "html" | "blocks" | "markdown", raw, title, version }` and a matching write. `version` is whatever lets the stale check be exact: the raw content for WordPress, `body_html` for Shopify (articles and pages), the file's blob SHA for GitHub. The queue stores `current_value` / `pre_change_value` as the raw content, so undo works the same everywhere.
- **The writer outputs neutral HTML** (the existing small tag set: p, h2, h3, ul, ol, li, strong, em, a), plus the keep-tokens. The connector converts it to its own format: Gutenberg blocks or classic HTML for WordPress, plain HTML for Shopify `body_html`, Markdown for GitHub. Keep-token locking runs per format. HTML: images, figures, embeds, tables, shortcodes, non-text blocks. Markdown: frontmatter (never edited by the rewrite), images, code blocks, raw HTML blocks, MDX/JSX components and shortcodes. Shopify article bodies follow the HTML rules.
- **Titles and meta stay separate items** (`seo_title`, `meta_description`), which Shopify (SEO fields) and GitHub (frontmatter keys) can map on their own.
- **Not decided now, noted for the GitHub connector:** a GitHub write may be a pull request, not a live change. The queue may then need an "awaiting merge" state between approved and applied, and undo could become a revert PR. Nothing here should block that. In particular, the article's status follows the change item's status, not the write call.
- **Competitors and gap detection** use only the crawl, sitemaps and GSC, so they already work on any platform.

## Left to the builder

- Prompt wording, token budget sizing, the exact caps (pages, sitemap URLs, GSC rows, competitor articles).
- The side-by-side vs toggle review layout and the "what changed" list format.
- The connector's raw post-content read/write shape (core REST `content.raw` with `context=edit`, as other content types use).
- Migrations, the stale-copy wording, and tests following the existing patterns.

## Decisions from the builder check

- Improve targets: articles and plain pages only; other ranking pages turn the idea into a supporting new article (Edmond).
- No rewrites without a content-capable connector (Edmond).
- Keep-tokens for media and block markup; page-builder posts refused (Claude's call).
- An open rewrite pauses section-level proposals on its page; queueing it rejects pending ones (Claude's call).
