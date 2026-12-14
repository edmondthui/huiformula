<?php
/**
 * Plugin Name:       HUI Connector
 * Plugin URI:        https://huiformula.com
 * Description:       Lets HUI read and write SEO titles, meta descriptions, canonicals, noindex and HUI-managed JSON-LD through your SEO plugin (Yoast SEO, Rank Math, All in One SEO) or a built-in fallback, plus redirects for missing pages, robots.txt, llms.txt and SEO title templates. Typed REST endpoints only; makes no outbound requests.
 * Version:           1.1.1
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

define( 'HUI_CONNECTOR_VERSION', '1.1.1' );
define( 'HUI_CONNECTOR_DIR', plugin_dir_path( __FILE__ ) );

require_once HUI_CONNECTOR_DIR . 'includes/class-hui-seo-adapters.php';
require_once HUI_CONNECTOR_DIR . 'includes/class-hui-meta.php';
require_once HUI_CONNECTOR_DIR . 'includes/class-hui-redirects.php';
require_once HUI_CONNECTOR_DIR . 'includes/class-hui-site-files.php';
require_once HUI_CONNECTOR_DIR . 'includes/class-hui-templates.php';

add_action( 'rest_api_init', array( 'HUI_Meta', 'register_routes' ) );
add_action( 'rest_api_init', array( 'HUI_Redirects', 'register_routes' ) );
add_action( 'rest_api_init', array( 'HUI_Site_Files', 'register_routes' ) );
add_action( 'rest_api_init', array( 'HUI_Templates', 'register_routes' ) );
add_action( 'init', array( 'HUI_Meta', 'register_front_end' ) );

// Redirects: only for requests WordPress has already decided are a 404, and
// before WordPress guesses a similar permalink (redirect_canonical, priority 10).
add_action( 'template_redirect', array( 'HUI_Redirects', 'maybe_redirect' ), 1 );

// robots.txt: last filter, so the stored text is exactly what is served.
add_filter( 'robots_txt', array( 'HUI_Site_Files', 'filter_robots' ), PHP_INT_MAX, 2 );

// llms.txt: matched on the request path, so no rewrite rule (and no flush) is needed.
add_action( 'parse_request', array( 'HUI_Site_Files', 'maybe_serve_llms' ), 0 );
