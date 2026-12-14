<?php
/**
 * Plugin Name:       HUI Connector
 * Plugin URI:        https://huiformula.com
 * Description:       Lets HUI read and write SEO titles, meta descriptions, canonicals, noindex and HUI-managed JSON-LD through your SEO plugin (Yoast SEO, Rank Math, All in One SEO) or a built-in fallback. Typed REST endpoints only; makes no outbound requests.
 * Version:           1.0.0
 * Requires at least: 6.0
 * Requires PHP:      7.4
 * Author:            HUI
 * Author URI:        https://huiformula.com
 * License:           GPL-2.0-or-later
 * License URI:       https://www.gnu.org/licenses/gpl-2.0.html
 * Text Domain:       hui-connector
 *
 * @package HUI_Connector
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

define( 'HUI_CONNECTOR_VERSION', '1.0.0' );
define( 'HUI_CONNECTOR_DIR', plugin_dir_path( __FILE__ ) );

require_once HUI_CONNECTOR_DIR . 'includes/class-hui-seo-adapters.php';
require_once HUI_CONNECTOR_DIR . 'includes/class-hui-meta.php';

add_action( 'rest_api_init', array( 'HUI_Meta', 'register_routes' ) );
add_action( 'init', array( 'HUI_Meta', 'register_front_end' ) );
