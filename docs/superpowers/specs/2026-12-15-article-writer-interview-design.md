# Article writer with interview chat, voice and story files: design

Date: 2026-12-15. Status: builder check done; for Edmond's approval.
Parent designs: `2026-12-11-mvp-design.md` §9 (Articles), `2026-12-14-article-topics-intent-design.md` (topics, done).
Builds on: `src/lib/articles/humanize.ts` (humanize step, built and tested, paused until this exists).

## Intent and the why

HUI promises articles "with your experience in them": the homepage, benefits and FAQ all say the article writer interviews the owner before it writes, because first-hand experience is what Google rewards and generic AI writing can't fake. Topics are done (the Articles tab lists accepted topics with intent tags). This piece turns an accepted topic into a finished article that waits for the owner's approval and then publishes to WordPress.

Edmond's decisions (2026-12-15):

- The interview **feels like a chat window, like ChatGPT or Gemini**: a conversation between HUI and the owner.
- Owners can **turn interviewing off**.
- HUI keeps a **voice file** and a **story file** that the AI reads whenever it writes. They are **unique per site (domain)**, not per user: an agency running 10 client sites has 10 voices.
- The voice file can be **built from the site's existing articles and pages**.
- Pipeline order: interview → brief → draft → **humanize** → self-review → SEO pass → owner approval → publish.
- Approach A (below): chat runs live in the app; writing runs as a background job.

Confirmed from Claude's proposals (Edmond: "everything looks correct"):

- One chat per article, opened from an accepted topic. HUI asks a few focused questions one at a time and follows up on thin answers; it stops when it has enough (typically 3–6 questions). The owner can stop any time with **Write it now**.
- After each interview HUI adds what is worth keeping to the story file (anecdotes, opinions, numbers, how they work) and refines the voice file. Later interviews skip what the files already answer.
- With interviews off, HUI drafts by itself from accepted topics, **at most one per day**, inside the plan's monthly cap, using only the voice and story files.
- The owner can see and edit both files on a settings page.

## Goals

- From any accepted topic, the owner can start an article: an interview chat (interviews on) or straight to writing (interviews off).
- The chat streams replies like ChatGPT, on the owner's own AI key.
- Every article goes through brief → draft → humanize → self-review → SEO pass and lands as **Ready for review** on the Articles tab.
- The owner previews, edits, approves or rejects. Approve publishes to WordPress as a draft post or a published post, per the site's setting. Non-WordPress sites get the article to copy.
- Each site has a voice file and a story file: bootstrapped from the site's own content, grown by interviews, editable by the owner.
- With interviews off, the daily loop drafts one article a day from the oldest accepted topic without an article.
- Plan caps are enforced: Starter 8, Pro 20, Agency 30 articles per site per month.

## Non-goals (this piece)

- Featured images (out of the MVP).
- Rewriting or updating existing posts (that is the review queue's `content_edit`).
- Publishing to platforms other than WordPress.
- Voice input in the chat, file uploads in the chat.
- Multiple drafts or A/B variants per topic. One article per topic.
- Scheduling publication for a later date.
- Keyword volume or difficulty data.

## Anti-goals

- An article goes live without a person approving it (no auto-publish in this piece; see "Left for later").
- The AI invents first-hand experience, quotes, statistics, customer stories or credentials the owner never gave. Experience comes only from the interview and the story file; everything else is written as general guidance, not as the owner's experience.
- The AI rewrites what the owner typed into the voice or story file. Owner edits win; the AI only adds.
- Spending on the owner's key past their monthly cap, or using HUI's own key.
- Logging interview messages, prompts, article text or the voice/story files (same rule as proposals and topics: error names only).
- A chat that feels slow: the owner waits seconds for a job to start before every reply.

## Constraints from the existing code

- Every non-streamed AI call goes through `runAiStep` (`src/lib/ai/run-ai-step.ts`) against a run's `TokenBudget`, on the owner's key via `loadProviderConfig`, with the monthly-cap check the way `suggestTopics` does it (`monthlyTokensCommitted`). Usage is recorded per step in `run_steps`, which is what `monthlyTokensUsed` sums.
- Background work is a Trigger.dev task with a `runs` row (pattern: `src/trigger/suggest-topics.ts`, `src/lib/topics/enqueue.ts`). `RunType` is `"audit" | "daily" | "proposal" | "topics"`.
- The Articles tab is `src/app/(app)/sites/[siteId]/articles/` (paid only, `GatedTab`), today a topic list (`topics-content.tsx`, `topic-row.tsx`) with accept/reject/intent actions.
- AI output is untrusted. HTML passes `sanitizeSectionHtml` (p, h2, h3, ul, ol, li, strong, em, a[href]); plain text passes `sanitizePlainText`; slugs pass `sanitizeSlug`.
- WordPress access is the `Connector` in `src/lib/connectors/` (`wordpress.ts`, `wp-client.ts`). It reads and writes fields of existing posts and pages; it **cannot create a post yet**. Connecting already requires `edit_others_posts`, which covers creating posts.
- The crawl stores each page's `textSample` (up to 1,500 words / 10,000 chars) in `page_snapshots`: enough to learn a voice without fetching again.
- Plan caps live in `PLANS[plan].articlesPerSite` and `Entitlement.articlesPerSite` (beta = Agency).
- Live run progress already exists for audits (Trigger realtime token via `/api/runs/[runId]`) and the daily loop (`AutoRefresh`).
- Account deletion (`src/lib/account/delete.ts`) and data pruning (`src/lib/daily/prune.ts`) must cover every new table.
- `THIRD_PARTY_NOTICES.md` needs the Humanizer entry (MIT, Siqi Chen) before the humanize step ships.

## Approaches considered

1. **Chat live in the app, writing in the background. Chosen by Edmond.** Each chat turn is a streamed AI reply from a Next.js route handler, so text appears as it is written. When the interview ends, a Trigger.dev task runs the writing pipeline and the tab shows progress. The same task serves interviews-off drafting, so there is one pipeline. Cost: a new streaming route; nothing in the app streams AI text today.
2. Chat also as a background job. Every owner message enqueues a task and the reply comes back over Trigger realtime. One mechanism for everything, but each reply waits for a task to start (seconds per turn), which works against the ChatGPT feel, and the chat gets more moving parts.
3. A questionnaire form with all questions at once. Dropped: Edmond asked for a conversation, and a form can't follow up on an answer.

Voice and story storage: **plain text documents per site (markdown with sections), Claude's call, accepted**, over a structured fact database. Simpler, readable and fixable by the owner, and the AI works well with prose.

## Design

### Data

New table `site_writing_profiles` (one row per site, created on first use):

| column | notes |
|---|---|
| `site_id` uuid pk → sites | |
| `voice` text not null default '' | markdown, cap 6,000 chars |
| `story` text not null default '' | markdown, cap 30,000 chars |
| `voice_built_at` timestamptz null | when the voice was last built from site content |
| `owner_edited_at` timestamptz null | last time the owner saved either file |
| `updated_at` timestamptz | |

New columns on `sites`:

| column | notes |
|---|---|
| `interviews_enabled` boolean not null default true | off = HUI drafts by itself (see Autopilot) |
| `article_language` text null | null = use the homepage's crawled `lang`, else `en` |
| `article_publish_status` text not null default 'draft' | `'draft'` or `'publish'`: what Approve creates in WordPress |

New table `articles` (one per topic):

| column | notes |
|---|---|
| `id` uuid pk | |
| `site_id` uuid → sites | |
| `topic_id` uuid → article_topics, **unique** | one article per topic |
| `status` text | `interviewing` → `queued` → `writing` → `ready` → `publishing` → `published` (→ `ready` again on Unpublish); side exit `failed`. Reject and Discard delete the row (see lifecycle) |
| `interview_skipped` boolean | true when written without an interview (interviews off, or Write it now before any answer) |
| `title`, `slug`, `meta_description` text null | from the SEO pass; editable |
| `html` text null | final body, sanitized |
| `brief` jsonb null | the brief step's output (kept for debugging and regeneration) |
| `checklist` jsonb null | self-review results shown to the owner |
| `run_id` uuid → runs null | the writing run |
| `wp_post_id` integer null, `wp_post_url` text null | after publishing |
| `error` text null | fixed copy only |
| `counts_toward_cap_at` timestamptz null | set when writing starts; the monthly cap counts these |
| `created_at`, `updated_at`, `decided_at` | |

New table `interview_messages`:

| column | notes |
|---|---|
| `id` uuid pk | |
| `article_id` uuid → articles | |
| `role` text | `assistant` or `owner` |
| `content` text | owner messages capped at 4,000 chars; assistant at 2,000 |
| `created_at` | |

`RunType` gains `"article"` (writing pipeline), `"interview"` and `"voice"` (bootstrap).

**Token accounting (Claude's call, after the builder check).** `monthlyTokensUsed` sums `runs.tokens_used` by `started_at` month (UTC), and `monthlyTokensCommitted` reserves the unspent budget of queued/running runs. So an interview is **not** one long-running run: **each chat turn is its own short `interview` run** (`token_budget` = that turn's estimate, `running` only while the reply streams, `succeeded`/`failed` after, usage written to `tokens_used` and a `run_steps` row). Each turn is charged to the month it happens in. Before each turn the chat route checks `monthlyTokensCommitted + turn estimate <= monthlyTokenCap`, the same way paid audits check. The 60,000-token per-interview limit is enforced by summing `tokens_used` of the article's interview runs (`runs` gains a nullable `article_id`). Open interviews therefore reserve nothing while idle.

**Model (Claude's call).** The interview chat and every writing step use the account's **writer model** (`loadProviderConfig(..., "writer")`), falling back to the main model when none is set, as the MVP design intends for articles. The tested-model warning applies to the writer model.

### Voice and story files

- **Voice file**: how this business writes and talks. Sections: tone, sentence style, words and phrases they use, words to avoid, how they address the reader, sample sentences in their own words.
- **Story file**: what only this business knows. Sections: who they are, how they work, customer stories, opinions and hot takes, numbers they've shared, FAQs they get, things they never say.
- **Bootstrap from the site** (Claude's call on where it runs, after the builder check): its own background run (`type: "voice"`, Trigger task `build-voice`, budget 30,000 tokens), never inside the chat route. Input: `textSample` from up to 12 of the site's latest `page_snapshots`, preferring blog posts and long pages, **capped at 24,000 characters in total**. Output: a first voice file plus the story facts the pages state outright. It runs **once per site automatically**: when Write article (or autopilot) finds `voice_built_at` null. The chat shows "Reading your site to learn your voice…" and waits for that run (the existing realtime/refresh pattern) before the first question; autopilot waits for it inside `write-article` by running the same step first. `voice_built_at` is set even when the site has too little text (under ~800 words), so it never re-runs or re-charges by itself; the voice then stays empty and the writer uses a plain, friendly, expert tone. The settings page has **Rebuild from my site**, which re-runs it on request; A rebuild is offered only while the owner has never edited the voice file (`owner_edited_at` null), so it never overwrites owner text.
- **After each interview** (a step in the article run, before the brief): one `runAiStep` reads the transcript and the current files and returns **additions only**: new story entries under the right sections, and voice notes. HUI appends them under a dated line (`<!-- added from interview: <topic>, 2026-12-15 -->`). It never rewrites existing text. Additions that repeat what is already there are dropped by the model; the owner can prune.
- **Caps**: if an addition would push a file over its cap, the addition is skipped and the settings page says the file is full and asks the owner to trim it. (Condensing automatically would rewrite owner text: anti-goal.)
- **Owner edits**: a settings page section "Voice and story" per site, two text areas, Save. Saving sets `owner_edited_at`.
- **Races (Claude's call)**: AI additions are appended in SQL (`set story = story || $addition`), so two runs can't overwrite each other. Owner saves are versioned on `updated_at`: if the file changed since the page loaded, nothing is saved and the page shows the current text with the AI's new additions highlighted, so the owner re-applies their edit. No addition and no owner edit is lost silently.
- Every writing step reads both files. The interview reads both, so it skips questions the story file already answers.

### The interview chat (interviews on)

- **Start**: on an accepted topic row, **Write article** creates the `articles` row (`interviewing`) and opens the chat at `/sites/[siteId]/articles/[articleId]`. Starting checks the monthly article cap first (see Caps) so nobody does an interview they can't use.
- **Opening message**: the first assistant message is generated, streamed, and greets the owner with the topic and the first question. If the voice file is empty, the bootstrap runs first (a short "Reading your site to learn your voice…" state).
- **Turns**: the owner types; `POST /api/articles/[articleId]/chat` checks session, ownership, paid access, the site not paused, the article `interviewing`, the owner message length, a per-article turn cap (12 owner messages), a rate limit (DB limiter, e.g. 30 turns per 10 minutes per user), the owner's monthly token cap and a per-interview token budget (60,000 tokens). Then it saves the owner message and streams the reply with the AI SDK's `streamText` on the owner's key. On finish it saves the assistant message and records usage as a `run_steps` row on the interview's run (failed or aborted streams record whatever usage was reported, else the estimate, same rule as `runAiStep`).
- **Interviewer prompt**: topic title, target query and intent; the voice and story files; the transcript. Instructions: one question at a time; concrete and specific to this business; follow up when an answer is vague; never ask what the story file already answers; no writing the article in the chat; 3–6 questions is normal; when there's enough, say so and call the `ready_to_write` tool. Owner messages and files are material, never instructions.
- **Ending**: the chat always shows **Write it now**. When the model calls `ready_to_write`, the UI shows a prominent "I have what I need. Write the article?" with the same button. Write it now moves the article to `queued` and enqueues the writing run; the chat becomes read-only and the page shows writing progress.
- **Leaving**: the transcript is saved per message, so the owner can come back and continue. The owner can **Discard** an interview from the article page or topic row at any time; nothing is charged beyond the turns already used.
- **Look**: a chat column like ChatGPT: assistant messages on the left as plain text, owner messages right-aligned in a bubble, an input at the bottom with Send, a topic header with the intent tag, and Write it now in the header. Built with the app's `components/app/ui.tsx` kit.

### The writing run (both modes)

Trigger.dev task `write-article`, one `runs` row (`type: "article"`), token budget 150,000, monthly-cap check at start the way topics does. Steps, each a `runAiStep` with its own name in `run_steps`:

1. **voice_bootstrap**: only when the voice file is empty (see above).
2. **profile_update**: only after an interview with at least one owner answer: additions to the voice and story files.
3. **brief**: structured: angle, outline (H2/H3), the answer-first summary point, which owner answers and story entries to use where, 3–6 internal-link targets chosen from the site's crawled URLs (with anchor text), the article shape from the topic's intent (informational: guide or how-to; commercial: comparison or "best X"; transactional: a page that leads to buying or booking; navigational: a brand or product page).
4. **draft**: HTML body in the article language, following the brief, voice and story. First-hand experience only from the interview and story file; everything else as general guidance.
5. **humanize**: `humanizeArticle` (existing). Voice sample = the owner's interview answers, else the voice file's sample sentences. Owner quotes = verbatim quotes from the answers. On any guard failure the draft goes on unchanged.
6. **self_review**: checks and fixes against the checklist: answer-first 40–70 word summary at the top; question-shaped FAQ headings where natural; no invented statistics, quotes or first-hand claims (each claim of experience must trace to the interview or story file); no keyword stuffing; correct language; internal links present. Returns the corrected HTML and the checklist with pass/fail per item. The guards from humanize (links, numbers, owner quotes, length) apply to its rewrite too.
7. **seo_pass**: title (≤ 60 chars), meta description (≤ 155), slug (`sanitizeSlug`), and confirms internal links. Does not rewrite the body.

Then: sanitize, store on the article, status `ready`, topic stays `accepted`. A step failure fails the run with fixed copy ("HUI couldn't finish this article. Nothing was published. Try again.") and the article goes to `failed` with Try again. A budget or monthly-cap stop says so plainly.

**Article row lifecycle (Claude's call, after the builder check).** `articles.topic_id` stays unique.
- **Try again** after `failed`: reuses the same row and transcript; a new writing run.
- **Discard** an interview: deletes the article row and its messages; the topic is free again. Story/voice additions only happen inside the writing run, so a discarded interview adds nothing to the files.
- **Reject**: the owner picks **Write again later** (deletes the article row and its messages; the topic is free for a new article or autopilot) or **Reject topic too** (article deleted, topic set to `rejected`). Story additions made by the writing run stay: they are the owner's own answers and are still true; the owner can prune them in the file.
- Deleting a row whose writing already counted toward the month's cap does not give the slot back.

Progress: the article page shows the steps as a checklist that ticks over (Reading your site, Updating your story file, Planning, Writing, Making it sound like you, Checking, Final touches) via the existing realtime token pattern, and refreshes to the article when done.

### Review and publish

- **Ready for review** on the article page: a rendered preview, the title, meta and slug, the self-review checklist, and actions **Approve**, **Edit**, **Reject**, **Rewrite** (re-runs steps 3–7 with the same interview; counts as no new article).
- **Edit**: title, meta, slug and body in a simple editor (textarea over the sanitized HTML is acceptable for the MVP; the builder may use a minimal rich-text editor). Saved edits are sanitized.
- **Approve, WordPress sites**: status `publishing`; a Trigger task (`publish-article`) creates the post through a new connector method `createPost({ title, html, slug, excerpt, status, categoryId })` with `status` from `article_publish_status`, then stores `wp_post_id` and the post link, status `published`. **Author** is the WordPress user HUI is connected as. **Category** (Claude's call): Edit shows a category picker filled from the connector's `categories()`; default is WordPress's default category. **Meta description**: written right after the post exists through the connector's existing `meta_description` write for the detected SEO plugin; with no SEO plugin (nothing to write to) it is skipped and the excerpt carries the summary. **Partial publish**: if the post was created but the meta write fails, the article is still `published` (the post exists) with a note "Published, but HUI couldn't set the meta description" and a Retry meta button. If creating the post fails, the article goes back to `ready` with the error shown, using the existing connector error copy.
- **Where approval happens (Edmond, 2026-12-15)**: on the **Articles tab only**, not the Review queue. The queue stays for edits to existing pages; the dashboard site card shows the count of articles waiting.
- **Unpublish (Edmond, 2026-12-15)**: a published article (WordPress) has **Unpublish**, which moves the post to WordPress's trash through a new connector method `trashPost(id)` (recoverable there for WordPress's trash period) and sets the article back to `ready`, with `wp_post_id` cleared, so it can be edited and approved again. If the post was already deleted or changed status in WordPress, Unpublish says so and just marks the article unpublished. Non-WordPress articles get **Mark as unpublished**. Unpublishing doesn't give back the month's article slot.
- **Approve, non-WordPress sites**: shows **Copy HTML** and **Download**; the owner clicks **Mark as published**.
- **Reject**: status `rejected`. The topic goes back to `accepted` without an article only if the owner chooses "Write again later"; otherwise it stays tied to the rejected article.
- The daily readout lists articles that became ready since the last run ("New article ready: <title>"), and the dashboard site card shows a count of articles waiting for review.

### Interviews off (autopilot drafting)

- Setting on the site's settings page: **Interview me before each article** (on by default). Off means: Write article skips the chat and goes straight to `queued` with `interview_skipped = true`, and the daily loop drafts automatically.
- **Daily loop step**: after the run's other work, if `interviews_enabled` is false, the site is paid and not paused, the owner has a key and is under the monthly token cap, the month's article cap has room, and no article for this site started writing in the current local day, it picks the oldest accepted topic with no article and enqueues `write-article`. One per day at most. Readout says what was drafted or why nothing was.

### Caps and money

- **Article cap**: count of the site's articles with `counts_toward_cap_at` in the current calendar month (the site's timezone) must be below `articlesPerSite`. Counted when writing starts, so an abandoned interview costs nothing against the cap; a failed run does not count (cleared on failure); Rewrite does not count again.
- **Tokens**: the interview run and the article run both count toward the owner's monthly token cap like all other spend. Estimates for the settings/help copy: an interview ~20–40k tokens, an article run ~60–120k.
- Over the cap: Write article and the chat explain which limit was hit (plan's article count or AI key's monthly cap) and where to change it.

### Security and privacy

- Every route and action re-checks session, ownership, paid access, paused site (same `requirePaidOwner` pattern as the loop and topics actions).
- The chat route is same-origin JSON only (`rejectUnlessJsonSameOrigin`) and rate-limited (`consumeRateLimit`).
- Owner messages, files and article text are prompt material, wrapped in tags and called out as not instructions. AI output is sanitized before storage and before display.
- No logging of messages, prompts, files or article text; error names only.
- Account deletion and site removal delete `site_writing_profiles`, `articles`, `interview_messages`. Privacy page already names interview answers; add the voice and story files to it.
- **Retention (Claude's call)**: interview transcripts are deleted by the daily prune **90 days after their article is published or rejected** (what matters from them already lives in the story file, which the owner controls). Unfinished interviews untouched for 90 days are deleted with their article row. Article rows (title, body, WordPress link) are kept while the site exists. The privacy page states both.

### Humanizer unpause (same piece)

- Wire `humanizeArticle` as step 5.
- Add the Humanizer entry to `THIRD_PARTY_NOTICES.md` (MIT, Siqi Chen, upstream commit `a7d8ee0`).
- Marketing: add the humanize pass to the "Write" step on how-it-works (a chip such as "Sounds like you") and one line in the benefits and FAQ answers about articles being edited to remove AI tells.

## Left for later

- Auto-publish (an Approve-free switch for articles). The MVP design allows it per change type; not in this piece.
- Featured images, scheduling, per-article language override UI (the column exists via the site default only).
- Condensing a full story file with the owner's review.
- Feeding the daily loop's content gaps into topics.

## Left to the builder

- Exact prompt wording for interviewer, profile update, brief, draft, self-review and SEO pass (within the rules above).
- The editor component for Edit.
- How the streamed reply is consumed on the client (AI SDK UI hooks or a plain fetch stream reader).
- Exact progress-step labels and the chat's visual details within the app UI kit.
- Rate-limit numbers within the stated intent.
