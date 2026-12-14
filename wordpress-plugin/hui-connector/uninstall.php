<?php
/**
 * Uninstall: remove only what HUI Connector itself stored.
 *
 * Deletes the exact post meta keys and option names this plugin creates.
 * Values written through an SEO plugin (Yoast SEO, Rank Math, All in One SEO)
 * belong to that plugin and are left untouched.
 *
 * @package HUI_Connector
 */

if ( ! defined( 'WP_UNINSTALL_PLUGIN' ) ) {
	exit;
}

$hui_meta_keys = array(
	'_hui_seo_title',
	'_hui_meta_description',
	'_hui_canonical',
	'_hui_noindex',
	'_hui_jsonld',
);

foreach ( $hui_meta_keys as $hui_meta_key ) {
	delete_post_meta_by_key( $hui_meta_key );
}

// Options this plugin creates. Title templates are written into the SEO
// plugin's own options and are left alone.
$hui_option_names = array(
	'hui_redirects',
	'hui_robots_txt',
	'hui_llms_txt',
);

foreach ( $hui_option_names as $hui_option_name ) {
	delete_option( $hui_option_name );
}
