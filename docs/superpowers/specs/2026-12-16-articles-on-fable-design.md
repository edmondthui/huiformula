# HUI — Article writing and page rewrites across WordPress, Shopify and GitHub — Design

Status: **approved by Edmond, 2026-12-16** (short design; it adjusts existing plans rather than adding a new system).
Builds on: `2026-12-15-topic-gaps-improve-competitors-design.md` (Part 2, page rewrites), `2026-12-15-article-writer-interview-design.md`,
`2026-12-15-shopify-connector-design.md`, `2026-12-15-github-connector-design.md`. Plans: 9 (post rewrites), 11 (Shopify), 12 (GitHub).

## Why

Edmond accepted an "Improve page" topic on coffeeinformer.com (WordPress, connected) and got "HUI can't rewrite existing
pages yet". 12 of that site's 30 suggested topics are improve topics. He wants HUI to write new articles and rewrite
existing pages, and publish both through whichever connector the site has: WordPress now, Shopify and GitHub as they land.
He asked for this "using Fable" (Claude Fable 5.2).

## Decisions

1. **Keys: no change.** Writing and rewriting use the existing key logic: the account's own saved key and its models when
   it has one; otherwise, for a paying account, HUI's free Google key (`getActiveKey` / `loadProviderConfig`). No new key
   path, no HUI-paid Anthropic key.
2. **Fable is a choice, not a default.** Claude Fable 5.2 stays in the model list for owners who pick their own writer
   model. "Optimize models automatically" keeps Claude Opus 5.5 for important work on Anthropic (`MODEL_TIERS` unchanged).
   Edmond chose this over moving Optimize to Fable (about twice Opus's price).
3. **Rewrites first, on WordPress.** Build plan 9 now. It unblocks coffeeinformer.com's improve topics. Its safety rules
   stand: the rewrite is shown beside the current page, nothing goes live without approval, a stale check runs first,
   Undo restores the old version, media survive byte for byte.
4. **Shopify and GitHub as their connectors land.** Plans 11 and 12 add article publishing there. Plan 9's "integrations
   land first" rulings already cover rewrites on both (Shopify `html` bodies; GitHub `markdown`, a pull-request apply
   waits as `publishing` until merged). Order: plan 9, then 11, then 12; each later plan turns on `post_rewrite` for its
   connector through `connector.supports("post_rewrite", …)`.
5. **Free-key safeguards (new, from the 2026-12-16 topics outage).** Gemini (HUI's free model) refused the topic schema
   ("too many states for serving") because of a bounded array of objects. So:
   - Every structured-output schema the writer or rewrite sends must be accepted by the free model. No `.min`/`.max`
     on arrays of objects, no numeric bounds or string formats in a schema sent to a model; enforce those in code after
     parsing. A test asserts this for every exported AI schema (static check of the JSON schema), and the plan includes
     a live probe against `HUI_FREE_MODEL` before shipping.
   - Rate limits: when the provider answers "quota exceeded / too many requests", the step waits and retries with
     backoff before failing the run, so a burst of section rewrites on the free tier finishes instead of failing.

## Approaches considered

- **Adjust plans 9/11/12 (chosen).** The rewrite design, the connector seams and the key logic exist; the gaps are the
  free-model safeguards and execution order.
- **HUI-paid Fable for every paying account.** Rejected for now: about $1–2 per article on HUI's bill, needing per-plan
  article limits. Can follow once Fable's output has been compared.
- **Optimize moves to Fable.** Rejected by Edmond: keep Opus 5.5.

## Non-goals

New key types; changing plan prices or article allowances; images in articles; rewriting a page's URL, title or categories
(plan 9 queues title/description as separate items).

## Left to the builder

Exact retry/backoff numbers; where the schema check lives (one test over all exported AI schemas is enough); whether the
live probe is a script under `scripts/` or a skipped-by-default test.
