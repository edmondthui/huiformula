<?php
/**
 * robots.txt and llms.txt.
 *
 * REST: GET / POST hui/v1/robots and hui/v1/llms. The text is stored in the
 * options `hui_robots_txt` and `hui_llms_txt` (not autoloaded: each is read
 * only when that file is requested). Nothing is ever written to disk, and a
 * real file in the site root always wins: the endpoints refuse to store text
 * while one exists.
 *
 * @package HUI_Connector
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Site file endpoints and output.
 */
class HUI_Site_Files {

	const ROBOTS_OPTION = 'hui_robots_txt';
	const LLMS_OPTION   = 'hui_llms_txt';
	const ROBOTS_MAX    = 5000;
	const LLMS_MAX      = 20000;

	/* ---------------------------------------------------------------------
	 * Routes
	 * ------------------------------------------------------------------- */

	/**
	 * @return void
	 */
	public static function register_routes() {
		$routes = array(
			'/robots' => array( 'get_robots', 'update_robots' ),
			'/llms'   => array( 'get_llms', 'update_llms' ),
		);
		foreach ( $routes as $route => $callbacks ) {
			register_rest_route(
				HUI_Meta::REST_NAMESPACE,
				$route,
				array(
					array(
						'methods'             => WP_REST_Server::READABLE,
						'callback'            => array( __CLASS__, $callbacks[0] ),
						'permission_callback' => array( __CLASS__, 'can_manage' ),
					),
					array(
						'methods'             => WP_REST_Server::CREATABLE,
						'callback'            => array( __CLASS__, $callbacks[1] ),
						'permission_callback' => array( __CLASS__, 'can_manage' ),
					),
				)
			);
		}
	}

	/**
	 * @return true|WP_Error
	 */
	public static function can_manage() {
		if ( ! current_user_can( 'manage_options' ) ) {
			return new WP_Error( 'hui_forbidden', 'Changing robots.txt or llms.txt needs an Administrator.', array( 'status' => rest_authorization_required_code() ) );
		}
		return true;
	}

	/* ---------------------------------------------------------------------
	 * Shared helpers
	 * ------------------------------------------------------------------- */

	/**
	 * Stored text, or null when nothing is stored.
	 *
	 * @param string $option Option name.
	 * @return string|null
	 */
	private static function stored( $option ) {
		$text = get_option( $option, null );
		return ( is_string( $text ) && '' !== $text ) ? $text : null;
	}

	/**
	 * Store the text, or delete the option when it is empty.
	 *
	 * @param string $option Option name.
	 * @param string $text   Validated text ('' removes).
	 * @return true|WP_Error
	 */
	private static function store( $option, $text ) {
		if ( '' === $text ) {
			delete_option( $option );
		} else {
			update_option( $option, $text, false );
		}
		$now = self::stored( $option );
		if ( ( '' === $text ? null : $text ) !== $now ) {
			return new WP_Error( 'hui_write_failed', 'The text could not be saved.', array( 'status' => 500 ) );
		}
		return true;
	}

	/**
	 * Unix line endings, no trailing whitespace on any line, no blank lines
	 * at the start or end. HUI sends text already in this form, so what is
	 * stored is what was sent.
	 *
	 * @param string $text Raw text.
	 * @return string
	 */
	private static function normalize_text( $text ) {
		$lines = explode( "\n", str_replace( array( "\r\n", "\r" ), "\n", $text ) );
		foreach ( $lines as $i => $line ) {
			$lines[ $i ] = rtrim( $line );
		}
		return trim( implode( "\n", $lines ) );
	}

	/**
	 * @param string $text Text.
	 * @return int Characters.
	 */
	private static function length( $text ) {
		return function_exists( 'mb_strlen' ) ? mb_strlen( $text, 'UTF-8' ) : strlen( $text );
	}

	/**
	 * @param string $field   Field name.
	 * @param string $message Message.
	 * @return WP_Error
	 */
	private static function invalid( $field, $message ) {
		return new WP_Error( 'hui_invalid_' . $field, $message, array( 'status' => 400 ) );
	}

	/**
	 * The `text` field of a write: a string, or null for "remove".
	 *
	 * @param WP_REST_Request $request Request.
	 * @return string|WP_Error Raw string ('' for null).
	 */
	private static function text_param( $request ) {
		$params = HUI_Meta::request_params( $request );
		if ( ! array_key_exists( 'text', $params ) ) {
			return new WP_Error( 'hui_no_fields', 'Send text (an empty string removes it).', array( 'status' => 400 ) );
		}
		if ( null === $params['text'] ) {
			return '';
		}
		if ( ! is_string( $params['text'] ) ) {
			return self::invalid( 'text', 'text must be a string.' );
		}
		return $params['text'];
	}

	/**
	 * @param string $name File name.
	 * @return WP_Error
	 */
	private static function physical_error( $name ) {
		return new WP_Error(
			'hui_physical_file',
			'A real ' . $name . ' file exists in the site root, so WordPress cannot serve this one. Edit or remove that file instead.',
			array(
				'status'   => 409,
				'physical' => true,
			)
		);
	}

	/**
	 * Whether "Discourage search engines from indexing this site" is on.
	 *
	 * @return bool
	 */
	private static function discouraged() {
		return '0' === (string) get_option( 'blog_public' );
	}

	/**
	 * @return string GET or HEAD, else ''.
	 */
	private static function read_method() {
		$method = isset( $_SERVER['REQUEST_METHOD'] ) ? strtoupper( sanitize_text_field( wp_unslash( $_SERVER['REQUEST_METHOD'] ) ) ) : 'GET';
		return ( 'GET' === $method || 'HEAD' === $method ) ? $method : '';
	}

	/* ---------------------------------------------------------------------
	 * robots.txt
	 * ------------------------------------------------------------------- */

	/**
	 * Only User-agent, Allow, Disallow, Sitemap and Crawl-delay lines,
	 * comments and blank lines; at least one directive; at most 5,000
	 * characters. Mirrors HUI's own check, but refuses instead of dropping
	 * lines, so nothing is stored that was not sent.
	 *
	 * @param string $raw Raw text.
	 * @return string|WP_Error Normalized text ('' = remove).
	 */
	private static function clean_robots( $raw ) {
		if ( strlen( $raw ) > 4 * self::ROBOTS_MAX || 1 !== preg_match( '//u', $raw ) ) {
			return self::invalid( 'text', 'robots.txt text is too long or is not valid UTF-8.' );
		}
		$text = self::normalize_text( $raw );
		if ( '' === $text ) {
			return '';
		}
		if ( self::length( $text ) > self::ROBOTS_MAX ) {
			return self::invalid( 'text', 'robots.txt text is longer than ' . self::ROBOTS_MAX . ' characters.' );
		}
		$has_directive = false;
		foreach ( explode( "\n", $text ) as $line ) {
			if ( false !== strpos( $line, '<' ) || preg_match( '/[\x{2028}\x{2029}]/u', $line ) ) {
				return self::invalid( 'text', 'robots.txt text must not contain markup.' );
			}
			if ( 1 !== preg_match( '/^\s*(#.*|(user-agent|allow|disallow|sitemap|crawl-delay)\s*:.*)?$/iD', $line, $match ) ) {
				return self::invalid( 'text', 'robots.txt may only contain User-agent, Allow, Disallow, Sitemap and Crawl-delay lines, comments and blank lines.' );
			}
			if ( ! empty( $match[2] ) ) {
				$has_directive = true;
			}
		}
		if ( ! $has_directive ) {
			return self::invalid( 'text', 'robots.txt text needs at least one rule. Send an empty string to go back to the WordPress default.' );
		}
		return $text;
	}

	/**
	 * @return array
	 */
	private static function robots_state() {
		$text        = self::stored( self::ROBOTS_OPTION );
		$physical    = HUI_Meta::physical_file_exists( 'robots.txt' );
		$discouraged = self::discouraged();
		return array(
			'text'        => $text,
			'physical'    => $physical,
			'discouraged' => $discouraged,
			'serving'     => null !== $text && ! $physical && ! $discouraged,
		);
	}

	/**
	 * GET /hui/v1/robots
	 *
	 * @return WP_REST_Response
	 */
	public static function get_robots() {
		return rest_ensure_response( self::robots_state() );
	}

	/**
	 * POST /hui/v1/robots { text }
	 *
	 * Refused while a real robots.txt exists, except for removing the stored
	 * text, which is always allowed.
	 *
	 * @param WP_REST_Request $request Request.
	 * @return WP_REST_Response|WP_Error
	 */
	public static function update_robots( $request ) {
		$raw = self::text_param( $request );
		if ( is_wp_error( $raw ) ) {
			return $raw;
		}
		$text = self::clean_robots( $raw );
		if ( is_wp_error( $text ) ) {
			return $text;
		}
		if ( '' !== $text && HUI_Meta::physical_file_exists( 'robots.txt' ) ) {
			return self::physical_error( 'robots.txt' );
		}
		$stored = self::store( self::ROBOTS_OPTION, $text );
		if ( is_wp_error( $stored ) ) {
			return $stored;
		}
		return rest_ensure_response( self::robots_state() );
	}

	/**
	 * robots_txt filter, run last: the stored text replaces what WordPress
	 * and other plugins built, so what is served is exactly what was stored.
	 *
	 * Left alone when nothing is stored, when a real file exists, when the
	 * stored text no longer passes validation, or when the site is set to
	 * discourage search engines (WordPress's "Disallow: /" stays).
	 *
	 * @param string    $output Text so far.
	 * @param bool|null $public Whether the site is public.
	 * @return string
	 */
	public static function filter_robots( $output, $public = null ) {
		if ( self::discouraged() || ( null !== $public && ! $public ) ) {
			return $output;
		}
		$text = self::stored( self::ROBOTS_OPTION );
		if ( null === $text || HUI_Meta::physical_file_exists( 'robots.txt' ) ) {
			return $output;
		}
		$clean = self::clean_robots( $text );
		if ( is_wp_error( $clean ) || '' === $clean ) {
			return $output;
		}
		return $clean . "\n";
	}

	/* ---------------------------------------------------------------------
	 * llms.txt
	 * ------------------------------------------------------------------- */

	/**
	 * Markdown text, at most 20,000 characters, with no HTML-like markup:
	 * any "<" followed by a letter, "!", "/" or "?" is refused, except a
	 * Markdown autolink "<http(s)://…>". Same rule as HUI's own check (the
	 * character class is JavaScript's \s, spelled out).
	 *
	 * @param string $raw Raw text.
	 * @return string|WP_Error Normalized text ('' = remove).
	 */
	private static function clean_llms( $raw ) {
		if ( strlen( $raw ) > 4 * self::LLMS_MAX || 1 !== preg_match( '//u', $raw ) ) {
			return self::invalid( 'text', 'llms.txt text is too long or is not valid UTF-8.' );
		}
		$tag_like = '/<(?!https?:\/\/[^\x{09}-\x{0D}\x{20}\x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}<>]*>)[A-Za-z!\/?]/u';
		if ( 0 !== preg_match( $tag_like, $raw ) ) {
			return self::invalid( 'text', 'llms.txt must be plain Markdown text without HTML tags.' );
		}
		$text = self::normalize_text( $raw );
		if ( self::length( $text ) > self::LLMS_MAX ) {
			return self::invalid( 'text', 'llms.txt text is longer than ' . self::LLMS_MAX . ' characters.' );
		}
		return $text;
	}

	/**
	 * @return array
	 */
	private static function llms_state() {
		$text     = self::stored( self::LLMS_OPTION );
		$physical = HUI_Meta::physical_file_exists( 'llms.txt' );
		return array(
			'text'     => $text,
			'physical' => $physical,
			'serving'  => null !== $text && ! $physical,
		);
	}

	/**
	 * GET /hui/v1/llms
	 *
	 * @return WP_REST_Response
	 */
	public static function get_llms() {
		return rest_ensure_response( self::llms_state() );
	}

	/**
	 * POST /hui/v1/llms { text }
	 *
	 * @param WP_REST_Request $request Request.
	 * @return WP_REST_Response|WP_Error
	 */
	public static function update_llms( $request ) {
		$raw = self::text_param( $request );
		if ( is_wp_error( $raw ) ) {
			return $raw;
		}
		$text = self::clean_llms( $raw );
		if ( is_wp_error( $text ) ) {
			return $text;
		}
		if ( '' !== $text && HUI_Meta::physical_file_exists( 'llms.txt' ) ) {
			return self::physical_error( 'llms.txt' );
		}
		$stored = self::store( self::LLMS_OPTION, $text );
		if ( is_wp_error( $stored ) ) {
			return $stored;
		}
		return rest_ensure_response( self::llms_state() );
	}

	/**
	 * parse_request: answer a request for <home>/llms.txt with the stored
	 * text. Matched on the request path, so it needs no rewrite rule and
	 * works with any permalink setting, as long as the web server passes the
	 * request to WordPress.
	 *
	 * @return void
	 */
	public static function maybe_serve_llms() {
		$method = self::read_method();
		if ( '' === $method || ! isset( $_SERVER['REQUEST_URI'] ) || ! is_string( $_SERVER['REQUEST_URI'] ) ) {
			return;
		}
		// phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized -- compared with a fixed path only.
		$uri       = wp_unslash( $_SERVER['REQUEST_URI'] );
		$path      = substr( $uri, 0, strcspn( $uri, '?#' ) );
		$home_path = wp_parse_url( home_url( '/' ), PHP_URL_PATH );
		$expected  = rtrim( is_string( $home_path ) ? $home_path : '', '/' ) . '/llms.txt';
		if ( $path !== $expected ) {
			return;
		}
		$text = self::stored( self::LLMS_OPTION );
		if ( null === $text || HUI_Meta::physical_file_exists( 'llms.txt' ) ) {
			return;
		}
		$clean = self::clean_llms( $text );
		if ( is_wp_error( $clean ) || '' === $clean || headers_sent() ) {
			return;
		}
		status_header( 200 );
		header( 'Content-Type: text/plain; charset=utf-8' );
		header( 'X-Content-Type-Options: nosniff' );
		if ( 'HEAD' !== $method ) {
			// phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- plain text, sent as text/plain with nosniff; tag-like markup is refused.
			echo $clean . "\n";
		}
		exit;
	}
}
