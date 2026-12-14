<?php
/**
 * REST endpoints (hui/v1) for page-level SEO fields, HUI-managed JSON-LD
 * output, and the fallback front-end output used when no SEO plugin is active.
 *
 * @package HUI_Connector
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Page-level endpoints and front-end output.
 */
class HUI_Meta {

	const REST_NAMESPACE = 'hui/v1';
	const JSONLD_KEY     = '_hui_jsonld';

	const MAX_TITLE_LENGTH       = 300;
	const MAX_DESCRIPTION_LENGTH = 1000;
	const MAX_CANONICAL_LENGTH   = 2000;
	const MAX_JSONLD_BYTES       = 20480;

	/* ---------------------------------------------------------------------
	 * Routes
	 * ------------------------------------------------------------------- */

	/**
	 * Register the typed routes. Nothing else is exposed.
	 *
	 * @return void
	 */
	public static function register_routes() {
		register_rest_route(
			self::REST_NAMESPACE,
			'/status',
			array(
				'methods'             => WP_REST_Server::READABLE,
				'callback'            => array( __CLASS__, 'get_status' ),
				'permission_callback' => array( __CLASS__, 'can_read_status' ),
			)
		);

		register_rest_route(
			self::REST_NAMESPACE,
			'/meta/(?P<id>[1-9][0-9]{0,18})',
			array(
				array(
					'methods'             => WP_REST_Server::READABLE,
					'callback'            => array( __CLASS__, 'get_meta' ),
					'permission_callback' => array( __CLASS__, 'can_edit_target' ),
				),
				array(
					'methods'             => WP_REST_Server::CREATABLE,
					'callback'            => array( __CLASS__, 'update_meta' ),
					'permission_callback' => array( __CLASS__, 'can_edit_target' ),
				),
			)
		);
	}

	/**
	 * Post types the meta endpoints accept.
	 *
	 * @return string[]
	 */
	public static function post_types() {
		$types = apply_filters( 'hui_connector_post_types', array( 'post', 'page' ) );
		return is_array( $types ) ? array_values( array_filter( $types, 'is_string' ) ) : array( 'post', 'page' );
	}

	/**
	 * @return true|WP_Error
	 */
	public static function can_read_status() {
		if ( ! current_user_can( 'edit_posts' ) ) {
			return new WP_Error( 'hui_forbidden', 'You are not allowed to use the HUI Connector.', array( 'status' => rest_authorization_required_code() ) );
		}
		return true;
	}

	/**
	 * Caller must be able to edit the target post, which must be a post or page.
	 *
	 * @param WP_REST_Request $request Request.
	 * @return true|WP_Error
	 */
	public static function can_edit_target( $request ) {
		// Checked first so anonymous callers cannot probe which IDs exist.
		if ( ! current_user_can( 'edit_posts' ) && ! current_user_can( 'edit_pages' ) ) {
			return new WP_Error( 'hui_forbidden', 'You are not allowed to use the HUI Connector.', array( 'status' => rest_authorization_required_code() ) );
		}
		$post = self::target_post( $request );
		if ( is_wp_error( $post ) ) {
			return $post;
		}
		if ( ! current_user_can( 'edit_post', $post->ID ) ) {
			return new WP_Error( 'hui_forbidden', 'You are not allowed to edit this post.', array( 'status' => rest_authorization_required_code() ) );
		}
		return true;
	}

	/**
	 * @param WP_REST_Request $request Request.
	 * @return WP_Post|WP_Error
	 */
	private static function target_post( $request ) {
		$post = get_post( (int) $request['id'] );
		if ( ! $post instanceof WP_Post || ! in_array( $post->post_type, self::post_types(), true ) ) {
			return new WP_Error( 'hui_not_found', 'No post or page with that ID.', array( 'status' => 404 ) );
		}
		return $post;
	}

	/* ---------------------------------------------------------------------
	 * Callbacks
	 * ------------------------------------------------------------------- */

	/**
	 * GET /hui/v1/status
	 *
	 * @return WP_REST_Response
	 */
	public static function get_status() {
		return rest_ensure_response(
			array(
				'plugin'            => 'hui-connector',
				'version'           => HUI_CONNECTOR_VERSION,
				'wp'                => get_bloginfo( 'version' ),
				'seo'               => HUI_SEO_Adapters::detect(),
				'canManageOptions'  => current_user_can( 'manage_options' ),
				'physicalRobotsTxt' => self::physical_file_exists( 'robots.txt' ),
				'physicalLlmsTxt'   => self::physical_file_exists( 'llms.txt' ),
			)
		);
	}

	/**
	 * Whether a real file sits in the site root (it would shadow anything
	 * WordPress serves at that path). Existence check only; never read.
	 *
	 * @param string $name Fixed file name.
	 * @return bool
	 */
	public static function physical_file_exists( $name ) {
		if ( ! function_exists( 'get_home_path' ) ) {
			require_once ABSPATH . 'wp-admin/includes/file.php';
		}
		return file_exists( trailingslashit( get_home_path() ) . $name );
	}

	/**
	 * The request's fields: the JSON body, else form fields, else nothing.
	 *
	 * @param WP_REST_Request $request Request.
	 * @return array
	 */
	public static function request_params( $request ) {
		$params = $request->get_json_params();
		if ( ! is_array( $params ) ) {
			$params = $request->get_body_params();
		}
		return is_array( $params ) ? $params : array();
	}

	/**
	 * GET /hui/v1/meta/<id>
	 *
	 * @param WP_REST_Request $request Request.
	 * @return WP_REST_Response|WP_Error
	 */
	public static function get_meta( $request ) {
		$post = self::target_post( $request );
		if ( is_wp_error( $post ) ) {
			return $post;
		}
		return self::meta_response( $post->ID );
	}

	/**
	 * Current stored values for a post.
	 *
	 * @param int $post_id Post ID.
	 * @return WP_REST_Response|WP_Error
	 */
	private static function meta_response( $post_id ) {
		$seo = HUI_SEO_Adapters::read( $post_id );
		if ( is_wp_error( $seo ) ) {
			return $seo;
		}
		$jsonld = get_post_meta( $post_id, self::JSONLD_KEY, true );
		return rest_ensure_response(
			array(
				'id'               => (int) $post_id,
				'seo_title'        => $seo['seo_title'],
				'meta_description' => $seo['meta_description'],
				'canonical'        => $seo['canonical'],
				'noindex'          => $seo['noindex'],
				'jsonld'           => ( is_string( $jsonld ) && '' !== $jsonld ) ? $jsonld : null,
			)
		);
	}

	/**
	 * POST /hui/v1/meta/<id>
	 *
	 * Every supplied field is validated before anything is written.
	 *
	 * @param WP_REST_Request $request Request.
	 * @return WP_REST_Response|WP_Error
	 */
	public static function update_meta( $request ) {
		$post = self::target_post( $request );
		if ( is_wp_error( $post ) ) {
			return $post;
		}

		$params = self::request_params( $request );

		// Canonical and noindex can take a page out of search results, so they
		// need an Editor-level user, as the SEO plugins' own advanced settings do.
		if ( array_key_exists( 'canonical', $params ) || array_key_exists( 'noindex', $params ) ) {
			$type_object = get_post_type_object( $post->post_type );
			$others_cap  = ( $type_object && isset( $type_object->cap->edit_others_posts ) ) ? $type_object->cap->edit_others_posts : 'edit_others_posts';
			if ( ! current_user_can( $others_cap ) ) {
				return new WP_Error( 'hui_forbidden_advanced', 'Changing canonical or noindex needs a user who can edit other people\'s posts (Editor or Administrator).', array( 'status' => 403 ) );
			}
		}

		$seo_fields = array();
		$has_jsonld = false;
		$jsonld     = '';

		if ( array_key_exists( 'seo_title', $params ) ) {
			$value = self::clean_text( $params['seo_title'], 'seo_title', self::MAX_TITLE_LENGTH );
			if ( is_wp_error( $value ) ) {
				return $value;
			}
			$seo_fields['seo_title'] = $value;
		}

		if ( array_key_exists( 'meta_description', $params ) ) {
			$value = self::clean_text( $params['meta_description'], 'meta_description', self::MAX_DESCRIPTION_LENGTH );
			if ( is_wp_error( $value ) ) {
				return $value;
			}
			$seo_fields['meta_description'] = $value;
		}

		if ( array_key_exists( 'canonical', $params ) ) {
			$value = self::clean_canonical( $params['canonical'] );
			if ( is_wp_error( $value ) ) {
				return $value;
			}
			$seo_fields['canonical'] = $value;
		}

		if ( array_key_exists( 'noindex', $params ) ) {
			$value = $params['noindex'];
			if ( null !== $value ) {
				if ( ! is_bool( $value ) && ! in_array( $value, array( 'true', 'false', '1', '0', 1, 0 ), true ) ) {
					return self::invalid( 'noindex', 'noindex must be true, false or null.' );
				}
				$value = rest_sanitize_boolean( $value );
			}
			$seo_fields['noindex'] = $value;
		}

		if ( array_key_exists( 'jsonld', $params ) ) {
			$value = self::clean_jsonld( $params['jsonld'] );
			if ( is_wp_error( $value ) ) {
				return $value;
			}
			$has_jsonld = true;
			$jsonld     = $value;
		}

		if ( empty( $seo_fields ) && ! $has_jsonld ) {
			return new WP_Error( 'hui_no_fields', 'Send at least one of: seo_title, meta_description, canonical, noindex, jsonld.', array( 'status' => 400 ) );
		}

		if ( ! empty( $seo_fields ) ) {
			$written = HUI_SEO_Adapters::write( $post->ID, $seo_fields );
			if ( is_wp_error( $written ) ) {
				return $written;
			}
		}

		if ( $has_jsonld ) {
			if ( '' === $jsonld ) {
				delete_post_meta( $post->ID, self::JSONLD_KEY );
			} else {
				// update_post_meta() unslashes; slash so JSON escapes survive.
				update_post_meta( $post->ID, self::JSONLD_KEY, wp_slash( $jsonld ) );
			}
		}

		clean_post_cache( $post->ID );

		return self::meta_response( $post->ID );
	}

	/* ---------------------------------------------------------------------
	 * Validation
	 * ------------------------------------------------------------------- */

	/**
	 * @param string $field   Field name.
	 * @param string $message Message.
	 * @return WP_Error
	 */
	private static function invalid( $field, $message ) {
		return new WP_Error( 'hui_invalid_' . $field, $message, array( 'status' => 400 ) );
	}

	/**
	 * Plain single-line text. null or '' clears.
	 *
	 * @param mixed  $value Raw value.
	 * @param string $field Field name.
	 * @param int    $max   Maximum characters.
	 * @return string|WP_Error
	 */
	private static function clean_text( $value, $field, $max ) {
		if ( null === $value ) {
			return '';
		}
		if ( ! is_string( $value ) ) {
			return self::invalid( $field, $field . ' must be a string.' );
		}
		$value  = sanitize_text_field( $value );
		$length = function_exists( 'mb_strlen' ) ? mb_strlen( $value, 'UTF-8' ) : strlen( $value );
		if ( $length > $max ) {
			return self::invalid( $field, $field . ' is longer than ' . $max . ' characters.' );
		}
		return $value;
	}

	/**
	 * Absolute http(s) URL. null or '' clears.
	 *
	 * @param mixed $value Raw value.
	 * @return string|WP_Error
	 */
	private static function clean_canonical( $value ) {
		if ( null === $value ) {
			return '';
		}
		if ( ! is_string( $value ) ) {
			return self::invalid( 'canonical', 'canonical must be a string.' );
		}
		$value = trim( $value );
		if ( '' === $value ) {
			return '';
		}
		if ( strlen( $value ) > self::MAX_CANONICAL_LENGTH || preg_match( '/[\s<>"\'\\\\]/', $value ) ) {
			return self::invalid( 'canonical', 'canonical must be an http(s) URL.' );
		}
		$scheme = strtolower( (string) wp_parse_url( $value, PHP_URL_SCHEME ) );
		$host   = (string) wp_parse_url( $value, PHP_URL_HOST );
		if ( ! in_array( $scheme, array( 'http', 'https' ), true ) || '' === $host ) {
			return self::invalid( 'canonical', 'canonical must be an http(s) URL.' );
		}
		$clean = esc_url_raw( $value, array( 'http', 'https' ) );
		if ( '' === $clean ) {
			return self::invalid( 'canonical', 'canonical must be an http(s) URL.' );
		}
		return $clean;
	}

	/**
	 * JSON-LD: a JSON string of at most 20 KB that parses to an object or
	 * array. null or '' clears. Stored as sent; re-encoded on output.
	 *
	 * @param mixed $value Raw value.
	 * @return string|WP_Error
	 */
	private static function clean_jsonld( $value ) {
		if ( null === $value ) {
			return '';
		}
		if ( ! is_string( $value ) ) {
			return self::invalid( 'jsonld', 'jsonld must be a JSON string.' );
		}
		if ( '' === trim( $value ) ) {
			return '';
		}
		if ( strlen( $value ) > self::MAX_JSONLD_BYTES ) {
			return self::invalid( 'jsonld', 'jsonld is larger than 20 KB.' );
		}
		if ( null === self::decode_jsonld( $value ) ) {
			return self::invalid( 'jsonld', 'jsonld must be valid JSON (an object or an array).' );
		}
		return $value;
	}

	/**
	 * Decode stored JSON-LD. Returns null unless it is an object or array.
	 *
	 * @param string $json JSON string.
	 * @return object|array|null
	 */
	private static function decode_jsonld( $json ) {
		if ( ! is_string( $json ) || '' === $json || ! wp_check_invalid_utf8( $json ) ) {
			return null;
		}
		$decoded = json_decode( $json, false, 64 );
		if ( JSON_ERROR_NONE !== json_last_error() ) {
			return null;
		}
		if ( ! is_array( $decoded ) && ! is_object( $decoded ) ) {
			return null;
		}
		return $decoded;
	}

	/* ---------------------------------------------------------------------
	 * Front end
	 * ------------------------------------------------------------------- */

	/**
	 * Hook front-end output. The fallback callbacks check at run time that
	 * no SEO plugin is active, so they never compete with one.
	 *
	 * @return void
	 */
	public static function register_front_end() {
		add_action( 'wp_head', array( __CLASS__, 'print_jsonld' ), 20 );

		add_filter( 'pre_get_document_title', array( __CLASS__, 'fallback_title' ), 20 );
		add_action( 'wp_head', array( __CLASS__, 'fallback_description' ), 1 );
		add_filter( 'get_canonical_url', array( __CLASS__, 'fallback_canonical' ), 20, 2 );
		add_filter( 'wp_robots', array( __CLASS__, 'fallback_robots' ), 20 );
	}

	/**
	 * ID of the post being viewed on a singular view, else 0.
	 *
	 * @return int
	 */
	private static function singular_id() {
		if ( is_admin() || ! is_singular() ) {
			return 0;
		}
		return (int) get_queried_object_id();
	}

	/**
	 * Fallback values for the viewed post, only when no SEO plugin is active.
	 *
	 * @return array|null
	 */
	private static function fallback_values() {
		$post_id = self::singular_id();
		if ( ! $post_id || 'none' !== HUI_SEO_Adapters::detect() ) {
			return null;
		}
		return HUI_SEO_Adapters::read_fallback( $post_id );
	}

	/**
	 * Print the HUI-managed JSON-LD for the viewed post.
	 *
	 * The stored string is decoded and re-encoded with JSON_HEX_TAG, so "<"
	 * and ">" leave as < / > and nothing stored can close the
	 * script element. Unparseable data is never printed, and nothing is
	 * printed while a password-protected post is still locked.
	 *
	 * @return void
	 */
	public static function print_jsonld() {
		$post_id = self::singular_id();
		if ( ! $post_id || post_password_required( $post_id ) ) {
			return;
		}
		$decoded = self::decode_jsonld( get_post_meta( $post_id, self::JSONLD_KEY, true ) );
		if ( null === $decoded ) {
			return;
		}
		$json = wp_json_encode( $decoded, JSON_HEX_TAG | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE );
		if ( ! is_string( $json ) || '' === $json || false !== stripos( $json, '</' ) ) {
			return;
		}
		// phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- JSON with < and > hex-escaped.
		echo "\n" . '<script type="application/ld+json" data-hui="1">' . $json . '</script>' . "\n";
	}

	/**
	 * WordPress prints a title returned from this filter as is, so it is
	 * escaped here.
	 *
	 * @param string $title Title so far ('' lets WordPress build it).
	 * @return string
	 */
	public static function fallback_title( $title ) {
		$values = self::fallback_values();
		if ( $values && null !== $values['seo_title'] ) {
			return esc_html( $values['seo_title'] );
		}
		return $title;
	}

	/**
	 * @return void
	 */
	public static function fallback_description() {
		$values = self::fallback_values();
		if ( $values && null !== $values['meta_description'] ) {
			echo '<meta name="description" content="' . esc_attr( $values['meta_description'] ) . '" />' . "\n";
		}
	}

	/**
	 * WordPress prints rel=canonical itself on singular views; override its
	 * URL instead of printing a second tag.
	 *
	 * @param string       $canonical_url Canonical URL.
	 * @param WP_Post|null $post          Post.
	 * @return string
	 */
	public static function fallback_canonical( $canonical_url, $post = null ) {
		if ( ! $post instanceof WP_Post || 'none' !== HUI_SEO_Adapters::detect() ) {
			return $canonical_url;
		}
		$values = HUI_SEO_Adapters::read_fallback( $post->ID );
		if ( null !== $values['canonical'] ) {
			return $values['canonical'];
		}
		return $canonical_url;
	}

	/**
	 * @param array $robots Robots directives.
	 * @return array
	 */
	public static function fallback_robots( $robots ) {
		$values = self::fallback_values();
		if ( ! $values || ! is_array( $robots ) ) {
			return $robots;
		}
		if ( true === $values['noindex'] ) {
			$robots['noindex'] = true;
			unset( $robots['index'] );
		}
		return $robots;
	}
}
