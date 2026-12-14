=== HUI Connector ===
Contributors: huiformula
Tags: seo, meta description, redirects, robots.txt, rest api
Requires at least: 6.0
Tested up to: 7.2
Requires PHP: 7.4
Stable tag: 1.1.1
License: GPL-2.0-or-later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

Lets HUI change SEO fields, redirects for missing pages, robots.txt, llms.txt and title templates on your site.

== Description ==

HUI Connector is the companion plugin for HUI (huiformula.com). It adds a small set of typed REST endpoints so that HUI can read and change page-level SEO fields on posts and pages, and a few site-wide SEO settings. Page-level fields go through whichever SEO plugin your site uses:

* Yoast SEO
* Rank Math
* All in One SEO
* or, when none of these is active, the plugin's own fallback fields

What it can change, per post or page:

* SEO title
* Meta description
* Canonical URL
* Noindex (only the index / noindex setting; other robots directives are kept)
* HUI-managed JSON-LD structured data

What it can change, site-wide:

* Redirects for pages that no longer exist. A redirect is only followed when WordPress would otherwise show "page not found", so it can never take over a working page. Redirects stay on your own site.
* The text of `robots.txt`, when your site has no real `robots.txt` file.
* The text of `/llms.txt`, when your site has no real `llms.txt` file.
* The SEO title templates for posts and pages, with Yoast SEO or Rank Math.

What it does not do:

* It makes no outbound requests. It never calls HUI or any other service.
* It has no settings page and adds nothing to wp-admin.
* It cannot install, update or remove plugins or themes, edit files or run code. It never writes a file: robots.txt and llms.txt are stored in the database and served by WordPress. The endpoints below are everything it offers.

= Endpoints =

All endpoints live under `/wp-json/hui/v1` and require a logged-in WordPress user, normally through an Application Password (Users > Profile > Application Passwords).

* `GET /status` (needs `edit_posts`): plugin version, WordPress version, the detected SEO plugin, whether the user can manage options, and whether a physical `robots.txt` or `llms.txt` file exists in the site root.
* `GET /meta/<id>` (needs permission to edit that post or page): the stored `seo_title`, `meta_description`, `canonical`, `noindex` and `jsonld`. Unset values are `null`. Values are returned as stored; title templates are not rendered.
* `POST /meta/<id>` (same permission; changing `canonical` or `noindex` also needs a user who can edit other people's posts, that is an Editor or Administrator): send any of those fields as JSON. An empty string clears a text field. `noindex` is `true`, `false`, or `null` to go back to the SEO plugin's default. `jsonld` is a JSON string of at most 20 KB. The response is the values read back after the write.
* `GET /redirects` (needs `edit_others_posts`, that is an Editor or Administrator): the list of `{ from, to, created }`.
* `POST /redirects` (same): `{ "from": "/old-page", "to": "https://your-site/new-page/" }` adds a redirect or changes the one for that `from`. `from` is a path on your site without a query string, at most 300 characters. `to` must be an http(s) URL on your site's own host. Refused: a redirect to itself, a `to` that is itself redirected, a `from` that another redirect points to, a `from` that is a published post or page, and a 501st redirect.
* `DELETE /redirects` (same): `{ "from": "/old-page" }` removes it. The response says `deleted: true` or `false`.
* `GET /robots` (needs `manage_options`, that is an Administrator): `{ text, physical, discouraged, serving }`. `text` is the stored text or `null`. `physical` is true when a real `robots.txt` file exists. `discouraged` is true when Settings > Reading > "Discourage search engines" is on.
* `POST /robots` (same): `{ "text": "…" }`. Only `User-agent`, `Allow`, `Disallow`, `Sitemap` and `Crawl-delay` lines, comments and blank lines, at most 5,000 characters. An empty string goes back to what WordPress and your SEO plugin produce. Refused with `physical: true` while a real file exists.
* `GET /llms`, `POST /llms` (needs `manage_options`): `{ text, physical, serving }`. Plain Markdown, at most 20,000 characters, no HTML tags. An empty string removes it. Refused with `physical: true` while a real file exists.
* `GET /templates` (needs `manage_options`): `{ supported, seo, post, page }`, the title templates for posts and pages. `{ supported: false }` with All in One SEO or no SEO plugin.
* `POST /templates` (same): `{ "post": "…", "page": "…" }`, either or both. One line of text, at most 300 characters, no angle brackets. `null` or an empty string clears a template so the SEO plugin's default applies.

= How the site-wide settings behave =

* Redirects are sent as a 301, only for a request that WordPress has already found to be a 404, and only to your site's own host.
* While HUI's robots.txt text is stored, it replaces the whole robots.txt that WordPress and other plugins would produce. It is not served while "Discourage search engines" is on; WordPress's own output stays in that case.
* `/llms.txt` is sent as `text/plain; charset=utf-8` with `X-Content-Type-Options: nosniff`. It needs your web server to pass requests for missing files to WordPress, which is the case whenever pretty permalinks work.
* Title templates are saved inside your SEO plugin's own settings. Only the post and the page title template are changed; every other setting is left as it is.

= Where values are stored =

* Yoast SEO: `_yoast_wpseo_title`, `_yoast_wpseo_metadesc`, `_yoast_wpseo_canonical`, `_yoast_wpseo_meta-robots-noindex`
* Rank Math: `rank_math_title`, `rank_math_description`, `rank_math_canonical_url`, `rank_math_robots`
* All in One SEO: its own `aioseo_posts` table, through All in One SEO's model
* No SEO plugin: `_hui_seo_title`, `_hui_meta_description`, `_hui_canonical`, `_hui_noindex`
* JSON-LD, always: `_hui_jsonld`, printed in the page head as `<script type="application/ld+json" data-hui="1">`
* Redirects, robots.txt and llms.txt: the options `hui_redirects`, `hui_robots_txt` and `hui_llms_txt`
* Title templates: Yoast SEO's `wpseo_titles` option (`title-post`, `title-page`), Rank Math's `rank-math-options-titles` option (`pt_post_title`, `pt_page_title`)

== Installation ==

1. Upload the `hui-connector` folder to `/wp-content/plugins/`, or upload the zip under Plugins > Add New > Upload Plugin.
2. Activate HUI Connector.
3. In HUI, open your site's Settings and press Connect WordPress. WordPress asks you to approve HUI; click Approve and you are sent back to HUI, connected. Sign in to WordPress as an Administrator if HUI should also manage robots.txt, llms.txt and title templates.

To connect by hand instead, create an Application Password under Users > Profile > Application Passwords and enter it in HUI. You can revoke HUI's access at any time on that same screen.

== External services ==

This plugin is the WordPress side of HUI, an SEO service at https://huiformula.com. The plugin itself makes no outbound requests and sends no data anywhere. HUI's servers call the endpoints above, with an Application Password you approved, to read and change the fields listed. What HUI stores and why is described in its terms (https://huiformula.com/terms) and privacy policy (https://huiformula.com/privacy).

== Frequently Asked Questions ==

= Does this plugin send my data anywhere? =

No. It only answers requests made to your site by a logged-in user. It never makes requests of its own.

= What happens to my SEO plugin's data? =

HUI Connector writes to the same fields your SEO plugin's editor box writes to. Changing noindex keeps every other robots setting (for example nofollow) as it was.

= What is removed when I delete the plugin? =

Only data the plugin stored itself: the post meta `_hui_seo_title`, `_hui_meta_description`, `_hui_canonical`, `_hui_noindex` and `_hui_jsonld`, and the options `hui_redirects`, `hui_robots_txt` and `hui_llms_txt`. Your redirects, robots.txt text and llms.txt stop working when the plugin is deactivated. Values written to your SEO plugin, including title templates, stay.

= I already have a robots.txt or llms.txt file. What happens? =

Nothing. A real file in your site root is always the one visitors get, and HUI Connector refuses to store its own text while that file exists.

== Changelog ==

= 1.1.1 =
* Readme: one-click connect from HUI, and an External services section.
* Request method read with wp_unslash and sanitize_text_field (WordPress coding standards).
* `status` reports version 1.1.1.

= 1.1.0 =
* Site-wide endpoints: redirects for missing pages, robots.txt, llms.txt, and post and page title templates for Yoast SEO and Rank Math.
* `status` reports version 1.1.0.

= 1.0.0 =
* First release: status and page-level meta endpoints, JSON-LD output, fallback output without an SEO plugin.
