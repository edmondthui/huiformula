<?php
/**
 * SEO title templates for posts and pages.
 *
 * REST: GET / POST hui/v1/templates. The templates live in the SEO plugin's
 * own settings: Yoast SEO's `wpseo_titles` (`title-post`, `title-page`) and
 * Rank Math's `rank-math-options-titles` (`pt_post_title`, `pt_page_title`).
 * A write reads that option, changes only the one key, and saves it again.
 * All in One SEO and "no SEO plugin" are not supported.
 *
 * @package HUI_Connector
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Title template endpoints.
 */
class HUI_Templates {

	const MAX_LENGTH = 300;

	/**
	 * @return void
	 */
	public static function register_routes() {
		register_rest_route(
			HUI_Meta::REST_NAMESPACE,
			'/templates',
			array(
				array(
					'methods'             => WP_REST_Server::READABLE,
					'callback'            => array( __CLASS__, 'get_templates' ),
					'permission_callback' => array( __CLASS__, 'can_manage' ),
				),
				array(
					'methods'             => WP_REST_Server::CREATABLE,
					'callback'            => array( __CLASS__, 'update_templates' ),
					'permission_callback' => array( __CLASS__, 'can_manage' ),
				),
			)
		);
	}

	/**
	 * @return true|WP_Error
	 */
	public static function can_manage() {
		if ( ! current_user_can( 'manage_options' ) ) {
			return new WP_Error( 'hui_forbidden', 'Changing SEO title templates needs an Administrator.', array( 'status' => rest_authorization_required_code() ) );
		}
		return true;
	}

	/**
	 * Where the active SEO plugin keeps its post and page title templates.
	 *
	 * @param string $seo Detected SEO plugin.
	 * @return array|null array( 'option' => name, 'post' => key, 'page' => key ), or null when unsupported.
	 */
	private static function location( $seo ) {
		if ( 'yoast' === $seo ) {
			return array(
				'option' => 'wpseo_titles',
				'post'   => 'title-post',
				'page'   => 'title-page',
			);
		}
		if ( 'rankmath' === $seo ) {
			return array(
				'option' => 'rank-math-options-titles',
				'post'   => 'pt_post_title',
				'page'   => 'pt_page_title',
			);
		}
		return null;
	}

	/**
	 * Current templates. A missing or empty template is null (the SEO
	 * plugin's built-in default applies).
	 *
	 * @return array
	 */
	private static function state() {
		$seo      = HUI_SEO_Adapters::detect();
		$location = self::location( $seo );
		if ( null === $location ) {
			return array(
				'supported' => false,
				'seo'       => $seo,
			);
		}
		$options = get_option( $location['option'] );
		$state   = array(
			'supported' => true,
			'seo'       => $seo,
		);
		foreach ( array( 'post', 'page' ) as $which ) {
			$value           = ( is_array( $options ) && isset( $options[ $location[ $which ] ] ) ) ? $options[ $location[ $which ] ] : null;
			$state[ $which ] = ( is_string( $value ) && '' !== $value ) ? $value : null;
		}
		return $state;
	}

	/**
	 * GET /hui/v1/templates
	 *
	 * @return WP_REST_Response
	 */
	public static function get_templates() {
		return rest_ensure_response( self::state() );
	}

	/**
	 * A template: one line of text with the SEO plugin's variables
	 * (%%title%%, %title%). null or '' clears. Refused, not cleaned, when it
	 * has angle brackets or control characters. WordPress's
	 * sanitize_text_field() is not used on purpose: it deletes "%ca", "%da"
	 * and the like, which would break %%category%% and %date%.
	 *
	 * @param mixed  $value Raw value.
	 * @param string $field Field name.
	 * @return string|WP_Error
	 */
	private static function clean_template( $value, $field ) {
		if ( null === $value ) {
			return '';
		}
		if ( ! is_string( $value ) ) {
			return new WP_Error( 'hui_invalid_' . $field, $field . ' must be a string.', array( 'status' => 400 ) );
		}
		$value = trim( $value );
		if ( 1 !== preg_match( '//u', $value ) || preg_match( '/[<>\x00-\x1F\x7F]/', $value ) ) {
			return new WP_Error( 'hui_invalid_' . $field, $field . ' must be one line of plain text without angle brackets.', array( 'status' => 400 ) );
		}
		$length = function_exists( 'mb_strlen' ) ? mb_strlen( $value, 'UTF-8' ) : strlen( $value );
		if ( $length > self::MAX_LENGTH ) {
			return new WP_Error( 'hui_invalid_' . $field, $field . ' is longer than ' . self::MAX_LENGTH . ' characters.', array( 'status' => 400 ) );
		}
		return $value;
	}

	/**
	 * POST /hui/v1/templates { post?, page? }
	 *
	 * Both fields are validated before anything is written. The templates
	 * are read back afterwards; if one is not what was sent (for example
	 * because the SEO plugin changed it while saving), the answer is a 500
	 * with what is stored now, never a success.
	 *
	 * @param WP_REST_Request $request Request.
	 * @return WP_REST_Response|WP_Error
	 */
	public static function update_templates( $request ) {
		$location = self::location( HUI_SEO_Adapters::detect() );
		if ( null === $location ) {
			return new WP_Error(
				'hui_templates_unsupported',
				'Title templates can only be changed with Yoast SEO or Rank Math.',
				array(
					'status'    => 409,
					'supported' => false,
				)
			);
		}

		$params  = HUI_Meta::request_params( $request );
		$changes = array();
		$sent    = array();
		foreach ( array( 'post', 'page' ) as $which ) {
			if ( array_key_exists( $which, $params ) ) {
				$value = self::clean_template( $params[ $which ], $which );
				if ( is_wp_error( $value ) ) {
					return $value;
				}
				$changes[ $location[ $which ] ] = $value;
				$sent[ $which ]                 = $value;
			}
		}
		if ( empty( $changes ) ) {
			return new WP_Error( 'hui_no_fields', 'Send at least one of: post, page.', array( 'status' => 400 ) );
		}

		$options = get_option( $location['option'] );
		if ( ! is_array( $options ) ) {
			return new WP_Error( 'hui_templates_unavailable', 'The SEO plugin\'s title settings could not be read, so nothing was changed.', array( 'status' => 409 ) );
		}

		$dirty = false;
		foreach ( $changes as $key => $value ) {
			$current = ( isset( $options[ $key ] ) && is_string( $options[ $key ] ) ) ? $options[ $key ] : '';
			if ( $current === $value ) {
				continue;
			}
			if ( '' === $value && 'rankmath' === HUI_SEO_Adapters::detect() ) {
				// Rank Math uses its built-in default when the key is absent.
				unset( $options[ $key ] );
			} else {
				$options[ $key ] = $value;
			}
			$dirty = true;
		}
		if ( $dirty ) {
			update_option( $location['option'], $options );
		}

		$state = self::state();
		foreach ( $sent as $which => $value ) {
			if ( ( '' === $value ? null : $value ) !== $state[ $which ] ) {
				return new WP_Error(
					'hui_write_failed',
					'The ' . $which . ' title template was not saved as sent.',
					array(
						'status' => 500,
						'stored' => array(
							'post' => $state['post'],
							'page' => $state['page'],
						),
					)
				);
			}
		}
		return rest_ensure_response( $state );
	}
}
