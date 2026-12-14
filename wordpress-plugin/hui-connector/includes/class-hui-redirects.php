<?php
/**
 * Redirects for pages that no longer exist.
 *
 * REST: GET / POST / DELETE hui/v1/redirects. Stored in the option
 * `hui_redirects` (not autoloaded: it is only read on a 404 and by these
 * endpoints). A redirect is served with a 301 only when WordPress has already
 * decided the request is a 404, so it can never take over a working URL.
 *
 * @package HUI_Connector
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Redirect endpoints and the 404 hook.
 */
class HUI_Redirects {

	const OPTION          = 'hui_redirects';
	const MAX_ENTRIES     = 500;
	const MAX_FROM_LENGTH = 300;
	const MAX_TO_LENGTH   = 2000;

	/* ---------------------------------------------------------------------
	 * Routes
	 * ------------------------------------------------------------------- */

	/**
	 * @return void
	 */
	public static function register_routes() {
		register_rest_route(
			HUI_Meta::REST_NAMESPACE,
			'/redirects',
			array(
				array(
					'methods'             => WP_REST_Server::READABLE,
					'callback'            => array( __CLASS__, 'list_redirects' ),
					'permission_callback' => array( __CLASS__, 'can_manage' ),
				),
				array(
					'methods'             => WP_REST_Server::CREATABLE,
					'callback'            => array( __CLASS__, 'upsert_redirect' ),
					'permission_callback' => array( __CLASS__, 'can_manage' ),
				),
				array(
					'methods'             => WP_REST_Server::DELETABLE,
					'callback'            => array( __CLASS__, 'delete_redirect' ),
					'permission_callback' => array( __CLASS__, 'can_manage' ),
				),
			)
		);
	}

	/**
	 * @return true|WP_Error
	 */
	public static function can_manage() {
		if ( ! current_user_can( 'edit_others_posts' ) ) {
			return new WP_Error( 'hui_forbidden', 'Managing redirects needs a user who can edit other people\'s posts (Editor or Administrator).', array( 'status' => rest_authorization_required_code() ) );
		}
		return true;
	}

	/* ---------------------------------------------------------------------
	 * Storage
	 * ------------------------------------------------------------------- */

	/**
	 * Stored redirects: from path => array( 'to' => URL, 'created' => UTC time ).
	 * Anything that does not have that shape is ignored.
	 *
	 * @return array
	 */
	private static function all() {
		$stored = get_option( self::OPTION, array() );
		if ( ! is_array( $stored ) ) {
			return array();
		}
		$map = array();
		foreach ( $stored as $from => $entry ) {
			if ( ! is_string( $from ) || '' === $from || '/' !== $from[0] ) {
				continue;
			}
			if ( ! is_array( $entry ) || ! isset( $entry['to'] ) || ! is_string( $entry['to'] ) || '' === $entry['to'] ) {
				continue;
			}
			$map[ $from ] = array(
				'to'      => $entry['to'],
				'created' => ( isset( $entry['created'] ) && is_string( $entry['created'] ) ) ? $entry['created'] : '',
			);
		}
		return $map;
	}

	/**
	 * @param array $map Redirect map.
	 * @return void
	 */
	private static function save( array $map ) {
		if ( empty( $map ) ) {
			delete_option( self::OPTION );
			return;
		}
		update_option( self::OPTION, $map, false );
	}

	/**
	 * @param string $from  From path.
	 * @param array  $entry Stored entry.
	 * @return array
	 */
	private static function shape( $from, array $entry ) {
		return array(
			'from'    => $from,
			'to'      => $entry['to'],
			'created' => $entry['created'],
		);
	}

	/* ---------------------------------------------------------------------
	 * Callbacks
	 * ------------------------------------------------------------------- */

	/**
	 * GET /hui/v1/redirects
	 *
	 * @return WP_REST_Response
	 */
	public static function list_redirects() {
		$list = array();
		foreach ( self::all() as $from => $entry ) {
			$list[] = self::shape( $from, $entry );
		}
		return rest_ensure_response( $list );
	}

	/**
	 * POST /hui/v1/redirects { from, to }
	 *
	 * @param WP_REST_Request $request Request.
	 * @return WP_REST_Response|WP_Error
	 */
	public static function upsert_redirect( $request ) {
		$params = HUI_Meta::request_params( $request );

		$from = self::clean_from( array_key_exists( 'from', $params ) ? $params['from'] : null );
		if ( is_wp_error( $from ) ) {
			return $from;
		}
		$to = self::clean_to( array_key_exists( 'to', $params ) ? $params['to'] : null );
		if ( is_wp_error( $to ) ) {
			return $to;
		}

		$to_path = self::path_of_url( $to );
		if ( $to_path === $from ) {
			return self::conflict( 'hui_redirect_loop', 'A path cannot be redirected to itself.' );
		}
		if ( self::is_live_path( $from ) ) {
			return self::conflict( 'hui_redirect_live_page', 'That path is a published page on this site. Only missing pages can be redirected.' );
		}

		$map = self::all();
		foreach ( $map as $other_from => $entry ) {
			if ( $other_from === $from ) {
				continue;
			}
			if ( $other_from === $to_path ) {
				return self::conflict( 'hui_redirect_chain', 'The destination is itself redirected. Point this redirect at the final page instead.' );
			}
			if ( self::path_of_url( $entry['to'] ) === $from ) {
				return self::conflict( 'hui_redirect_chain', 'Another redirect already points to this path. Change that redirect instead.' );
			}
		}

		if ( ! isset( $map[ $from ] ) && count( $map ) >= self::MAX_ENTRIES ) {
			return self::conflict( 'hui_redirects_full', 'This site already has ' . self::MAX_ENTRIES . ' HUI redirects. Remove one first.' );
		}

		if ( ! isset( $map[ $from ] ) || $map[ $from ]['to'] !== $to ) {
			$map[ $from ] = array(
				'to'      => $to,
				'created' => gmdate( 'Y-m-d\TH:i:s\Z' ),
			);
			self::save( $map );
		}

		$stored = self::all();
		if ( ! isset( $stored[ $from ] ) || $stored[ $from ]['to'] !== $to ) {
			return new WP_Error( 'hui_write_failed', 'The redirect could not be saved.', array( 'status' => 500 ) );
		}
		return rest_ensure_response( self::shape( $from, $stored[ $from ] ) );
	}

	/**
	 * DELETE /hui/v1/redirects { from }
	 *
	 * Removing a redirect that is not there is not an error: the response
	 * says `deleted: false`.
	 *
	 * @param WP_REST_Request $request Request.
	 * @return WP_REST_Response|WP_Error
	 */
	public static function delete_redirect( $request ) {
		$from = self::clean_from( $request->get_param( 'from' ) );
		if ( is_wp_error( $from ) ) {
			return $from;
		}
		$map     = self::all();
		$deleted = isset( $map[ $from ] );
		if ( $deleted ) {
			unset( $map[ $from ] );
			self::save( $map );
			$stored = self::all();
			if ( isset( $stored[ $from ] ) ) {
				return new WP_Error( 'hui_write_failed', 'The redirect could not be removed.', array( 'status' => 500 ) );
			}
		}
		return rest_ensure_response(
			array(
				'from'    => $from,
				'deleted' => $deleted,
			)
		);
	}

	/* ---------------------------------------------------------------------
	 * Validation
	 * ------------------------------------------------------------------- */

	/**
	 * @param string $code    Error code.
	 * @param string $message Message.
	 * @return WP_Error
	 */
	private static function conflict( $code, $message ) {
		return new WP_Error( $code, $message, array( 'status' => 409 ) );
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
	 * Decode a URL path and drop trailing slashes, so that `/old/`, `/old`
	 * and `/caf%C3%A9` vs `/café` compare equal. Returns null for anything
	 * that is not a clean path.
	 *
	 * @param string $path Raw (possibly percent-encoded) path.
	 * @return string|null "/" for the root, otherwise "/segment[/segment…]".
	 */
	private static function normalize_path( $path ) {
		if ( ! is_string( $path ) || '' === $path || '/' !== $path[0] ) {
			return null;
		}
		$path = rawurldecode( $path );
		if ( 1 !== preg_match( '//u', $path ) || preg_match( '/[\x00-\x1F\x7F?#\\\\<>"]/', $path ) ) {
			return null;
		}
		if ( 0 === strpos( $path, '//' ) ) {
			return null;
		}
		$path = rtrim( $path, '/' );
		return '' === $path ? '/' : $path;
	}

	/**
	 * `from`: a path on this site. No scheme, host, query string or fragment.
	 *
	 * @param mixed $value Raw value.
	 * @return string|WP_Error Normalized path.
	 */
	private static function clean_from( $value ) {
		$message = 'from must be a path on this site such as /old-page, without a query string or fragment.';
		if ( ! is_string( $value ) ) {
			return self::invalid( 'from', $message );
		}
		$value = trim( $value );
		if ( '' === $value || strlen( $value ) > 4 * self::MAX_FROM_LENGTH ) {
			return self::invalid( 'from', $message );
		}
		if ( preg_match( '/[\s?#\\\\]/', $value ) || false !== strpos( $value, '://' ) ) {
			return self::invalid( 'from', $message );
		}
		if ( '/' !== $value[0] ) {
			$value = '/' . $value;
		}
		$path = self::normalize_path( $value );
		if ( null === $path ) {
			return self::invalid( 'from', $message );
		}
		if ( '/' === $path || $path === self::home_path() ) {
			return self::invalid( 'from', 'The home page cannot be redirected.' );
		}
		$length = function_exists( 'mb_strlen' ) ? mb_strlen( $path, 'UTF-8' ) : strlen( $path );
		if ( $length > self::MAX_FROM_LENGTH ) {
			return self::invalid( 'from', 'from is longer than ' . self::MAX_FROM_LENGTH . ' characters.' );
		}
		return $path;
	}

	/**
	 * `to`: an absolute http(s) URL on this site's own host.
	 *
	 * @param mixed $value Raw value.
	 * @return string|WP_Error
	 */
	private static function clean_to( $value ) {
		$message = 'to must be an http(s) URL on this site.';
		if ( ! is_string( $value ) ) {
			return self::invalid( 'to', $message );
		}
		$value = trim( $value );
		if ( '' === $value || strlen( $value ) > self::MAX_TO_LENGTH || preg_match( '/[\s<>"\'\\\\]/', $value ) ) {
			return self::invalid( 'to', $message );
		}
		$parts = wp_parse_url( $value );
		$home  = wp_parse_url( home_url() );
		if ( ! is_array( $parts ) || ! is_array( $home ) || empty( $parts['scheme'] ) || empty( $parts['host'] ) || empty( $home['host'] ) ) {
			return self::invalid( 'to', $message );
		}
		if ( ! in_array( strtolower( $parts['scheme'] ), array( 'http', 'https' ), true ) || isset( $parts['user'] ) || isset( $parts['pass'] ) ) {
			return self::invalid( 'to', $message );
		}
		$same_host = strtolower( $parts['host'] ) === strtolower( $home['host'] );
		$same_port = ( isset( $parts['port'] ) ? (int) $parts['port'] : 0 ) === ( isset( $home['port'] ) ? (int) $home['port'] : 0 );
		if ( ! $same_host || ! $same_port ) {
			return self::invalid( 'to', 'to must be on this site (' . $home['host'] . '). Redirects to other sites are not allowed.' );
		}
		$clean = esc_url_raw( $value, array( 'http', 'https' ) );
		if ( '' === $clean || null === self::path_of_url( $clean ) ) {
			return self::invalid( 'to', $message );
		}
		return $clean;
	}

	/**
	 * Normalized path of a URL ("/" when it has none); null when unusable.
	 *
	 * @param string $url URL.
	 * @return string|null
	 */
	private static function path_of_url( $url ) {
		$path = wp_parse_url( $url, PHP_URL_PATH );
		if ( ! is_string( $path ) || '' === $path ) {
			return '/';
		}
		return self::normalize_path( $path );
	}

	/**
	 * Normalized path of the site's home URL ("/" for a site at the root).
	 *
	 * @return string
	 */
	private static function home_path() {
		$path = self::path_of_url( home_url( '/' ) );
		return null === $path ? '/' : $path;
	}

	/**
	 * Whether the path is the permalink of a published post or page.
	 *
	 * @param string $from Normalized path.
	 * @return bool
	 */
	private static function is_live_path( $from ) {
		$home = wp_parse_url( home_url() );
		if ( ! is_array( $home ) || empty( $home['host'] ) ) {
			return false;
		}
		$origin  = ( isset( $home['scheme'] ) ? $home['scheme'] : 'http' ) . '://' . $home['host'] . ( isset( $home['port'] ) ? ':' . $home['port'] : '' );
		$encoded = implode( '/', array_map( 'rawurlencode', explode( '/', $from ) ) );
		foreach ( array( $encoded, $encoded . '/' ) as $candidate ) {
			$post_id = url_to_postid( $origin . $candidate );
			if ( $post_id && 'publish' === get_post_status( $post_id ) ) {
				return true;
			}
		}
		return false;
	}

	/* ---------------------------------------------------------------------
	 * Front end
	 * ------------------------------------------------------------------- */

	/**
	 * Path of the current request, normalized like a stored `from`.
	 *
	 * @return string|null
	 */
	private static function request_path() {
		if ( ! isset( $_SERVER['REQUEST_URI'] ) || ! is_string( $_SERVER['REQUEST_URI'] ) ) {
			return null;
		}
		// phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized -- validated by normalize_path().
		$uri  = wp_unslash( $_SERVER['REQUEST_URI'] );
		$cut  = strcspn( $uri, '?#' );
		$path = self::normalize_path( substr( $uri, 0, $cut ) );
		return ( null === $path || '/' === $path ) ? null : $path;
	}

	/**
	 * template_redirect: send a stored redirect, only for a 404.
	 *
	 * The destination is checked again here, so a redirect stored before the
	 * site moved to another host is ignored instead of sent somewhere else.
	 *
	 * @return void
	 */
	public static function maybe_redirect() {
		if ( ! is_404() ) {
			return;
		}
		$method = isset( $_SERVER['REQUEST_METHOD'] ) ? strtoupper( sanitize_text_field( wp_unslash( $_SERVER['REQUEST_METHOD'] ) ) ) : 'GET';
		if ( 'GET' !== $method && 'HEAD' !== $method ) {
			return;
		}
		$path = self::request_path();
		if ( null === $path ) {
			return;
		}
		$map = self::all();
		if ( ! isset( $map[ $path ] ) ) {
			return;
		}
		$to = self::clean_to( $map[ $path ]['to'] );
		if ( is_wp_error( $to ) || self::path_of_url( $to ) === $path ) {
			return;
		}
		if ( wp_safe_redirect( $to, 301, 'HUI Connector' ) ) {
			exit;
		}
	}
}
