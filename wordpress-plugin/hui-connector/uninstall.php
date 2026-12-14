<?php
/**
 * Uninstall: remove only what HUI Connector itself stored.
 *
 * Deletes post meta whose key starts with `_hui_` and options whose name
 * starts with `hui_`. Values written through an SEO plugin (Yoast SEO, Rank
 * Math, All in One SEO) belong to that plugin and are left untouched.
 *
 * @package HUI_Connector
 */

if ( ! defined( 'WP_UNINSTALL_PLUGIN' ) ) {
	exit;
}

global $wpdb;

// phpcs:disable WordPress.DB.DirectDatabaseQuery
$wpdb->query(
	$wpdb->prepare(
		"DELETE FROM {$wpdb->postmeta} WHERE meta_key LIKE %s",
		$wpdb->esc_like( '_hui_' ) . '%'
	)
);

$hui_option_names = $wpdb->get_col(
	$wpdb->prepare(
		"SELECT option_name FROM {$wpdb->options} WHERE option_name LIKE %s",
		$wpdb->esc_like( 'hui_' ) . '%'
	)
);
// phpcs:enable

foreach ( (array) $hui_option_names as $hui_option_name ) {
	delete_option( $hui_option_name );
}

wp_cache_flush();
