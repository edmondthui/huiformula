=== HUI Connector ===
Contributors: hui
Tags: seo, meta description, canonical, schema, rest api
Requires at least: 6.0
Tested up to: 7.2
Requires PHP: 7.4
Stable tag: 1.0.0
License: GPL-2.0-or-later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

Lets HUI read and write SEO titles, meta descriptions, canonicals, noindex and JSON-LD through your SEO plugin.

== Description ==

HUI Connector is the companion plugin for HUI (huiformula.com). It adds a small set of typed REST endpoints so that HUI can read and change page-level SEO fields on posts and pages, through whichever SEO plugin your site uses:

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

What it does not do:

* It makes no outbound requests. It never calls HUI or any other service.
* It has no settings page and adds nothing to wp-admin.
* It cannot install, update or remove plugins or themes, edit files or run code. The endpoints below are everything it offers.

= Endpoints =

All endpoints live under `/wp-json/hui/v1` and require a logged-in WordPress user, normally through an Application Password (Users > Profile > Application Passwords).

* `GET /status` (needs `edit_posts`): plugin version, WordPress version, the detected SEO plugin, whether the user can manage options, and whether a physical `robots.txt` or `llms.txt` file exists in the site root.
* `GET /meta/<id>` (needs permission to edit that post or page): the stored `seo_title`, `meta_description`, `canonical`, `noindex` and `jsonld`. Unset values are `null`. Values are returned as stored; title templates are not rendered.
* `POST /meta/<id>` (same permission; changing `canonical` or `noindex` also needs a user who can edit other people's posts, that is an Editor or Administrator): send any of those fields as JSON. An empty string clears a text field. `noindex` is `true`, `false`, or `null` to go back to the SEO plugin's default. `jsonld` is a JSON string of at most 20 KB. The response is the values read back after the write.

= Where values are stored =

* Yoast SEO: `_yoast_wpseo_title`, `_yoast_wpseo_metadesc`, `_yoast_wpseo_canonical`, `_yoast_wpseo_meta-robots-noindex`
* Rank Math: `rank_math_title`, `rank_math_description`, `rank_math_canonical_url`, `rank_math_robots`
* All in One SEO: its own `aioseo_posts` table, through All in One SEO's model
* No SEO plugin: `_hui_seo_title`, `_hui_meta_description`, `_hui_canonical`, `_hui_noindex`
* JSON-LD, always: `_hui_jsonld`, printed in the page head as `<script type="application/ld+json" data-hui="1">`

== Installation ==

1. Upload the `hui-connector` folder to `/wp-content/plugins/`, or upload the zip under Plugins > Add New > Upload Plugin.
2. Activate HUI Connector.
3. Create an Application Password for a user who can edit your posts and pages, and enter it in HUI when connecting your site.

== Frequently Asked Questions ==

= Does this plugin send my data anywhere? =

No. It only answers requests made to your site by a logged-in user. It never makes requests of its own.

= What happens to my SEO plugin's data? =

HUI Connector writes to the same fields your SEO plugin's editor box writes to. Changing noindex keeps every other robots setting (for example nofollow) as it was.

= What is removed when I delete the plugin? =

Only data the plugin stored itself: the post meta `_hui_seo_title`, `_hui_meta_description`, `_hui_canonical`, `_hui_noindex` and `_hui_jsonld`. Values written to your SEO plugin stay.

== Changelog ==

= 1.0.0 =
* First release: status and page-level meta endpoints, JSON-LD output, fallback output without an SEO plugin.
