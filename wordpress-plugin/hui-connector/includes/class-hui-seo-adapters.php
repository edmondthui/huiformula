<?php
/**
 * SEO plugin adapters: read and write the page-level SEO fields through
 * whichever SEO plugin is active, or through HUI's own fallback meta.
 *
 * Field contract (all adapters):
 *   seo_title, meta_description, canonical: stored string, or null when unset.
 *   noindex: true (noindex stored), false (index stored explicitly),
 *            null (no per-post setting; the SEO plugin's default applies).
 *
 * @package HUI_Connector
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Static adapter collection.
 */
class HUI_SEO_Adapters {

	const YOAST_TITLE     = '_yoast_wpseo_title';
	const YOAST_DESC      = '_yoast_wpseo_metadesc';
	const YOAST_CANONICAL = '_yoast_wpseo_canonical';
	const YOAST_NOINDEX   = '_yoast_wpseo_meta-robots-noindex';

	const RM_TITLE     = 'rank_math_title';
	const RM_DESC      = 'rank_math_description';
	const RM_CANONICAL = 'rank_math_canonical_url';
	const RM_ROBOTS    = 'rank_math_robots';

	const HUI_TITLE     = '_hui_seo_title';
	const HUI_DESC      = '_hui_meta_description';
	const HUI_CANONICAL = '_hui_canonical';
	const HUI_NOINDEX   = '_hui_noindex';

	/**
	 * Which SEO plugin is active.
	 *
	 * @return string "yoast" | "rankmath" | "aioseo" | "none"
	 */
	public static function detect() {
		if ( defined( 'WPSEO_VERSION' ) ) {
			return 'yoast';
		}
		if ( defined( 'RANK_MATH_VERSION' ) || class_exists( 'RankMath', false ) ) {
			return 'rankmath';
		}
		if ( self::aioseo_available() ) {
			return 'aioseo';
		}
		return 'none';
	}

	/**
	 * Read the stored page-level fields.
	 *
	 * @param int $post_id Post ID.
	 * @return array|WP_Error
	 */
	public static function read( $post_id ) {
		switch ( self::detect() ) {
			case 'yoast':
				return self::read_yoast( $post_id );
			case 'rankmath':
				return self::read_rankmath( $post_id );
			case 'aioseo':
				return self::read_aioseo( $post_id );
			default:
				return self::read_fallback( $post_id );
		}
	}

	/**
	 * Write a subset of the page-level fields.
	 *
	 * @param int   $post_id Post ID.
	 * @param array $fields  Validated fields. Text fields: string ('' clears).
	 *                       noindex: true | false | null (null = back to default).
	 * @return true|WP_Error
	 */
	public static function write( $post_id, array $fields ) {
		switch ( self::detect() ) {
			case 'yoast':
				return self::write_yoast( $post_id, $fields );
			case 'rankmath':
				return self::write_rankmath( $post_id, $fields );
			case 'aioseo':
				return self::write_aioseo( $post_id, $fields );
			default:
				return self::write_fallback( $post_id, $fields );
		}
	}

	/* ---------------------------------------------------------------------
	 * Shared helpers
	 * ------------------------------------------------------------------- */

	/**
	 * Stored string meta, or null when missing or empty.
	 *
	 * @param int    $post_id Post ID.
	 * @param string $key     Meta key.
	 * @return string|null
	 */
	private static function meta_string( $post_id, $key ) {
		$value = get_post_meta( $post_id, $key, true );
		if ( ! is_string( $value ) || '' === $value ) {
			return null;
		}
		return $value;
	}

	/**
	 * Set a string meta, or delete it when the value is empty.
	 *
	 * @param int    $post_id Post ID.
	 * @param string $key     Meta key.
	 * @param string $value   Value ('' deletes).
	 * @return void
	 */
	private static function set_meta_string( $post_id, $key, $value ) {
		if ( '' === $value ) {
			delete_post_meta( $post_id, $key );
			return;
		}
		// update_post_meta() unslashes; slash so backslashes survive.
		update_post_meta( $post_id, $key, wp_slash( $value ) );
	}

	/**
	 * Write the three text fields to plain post meta keys.
	 *
	 * @param int   $post_id Post ID.
	 * @param array $fields  Fields.
	 * @param array $map     Field name => meta key.
	 * @return void
	 */
	private static function write_text_meta( $post_id, array $fields, array $map ) {
		foreach ( $map as $field => $key ) {
			if ( array_key_exists( $field, $fields ) ) {
				self::set_meta_string( $post_id, $key, (string) $fields[ $field ] );
			}
		}
	}

	/* ---------------------------------------------------------------------
	 * Yoast SEO
	 *
	 * `_yoast_wpseo_meta-robots-noindex`: "1" = noindex, "2" = index,
	 * "0" or missing = default for the post type (WPSEO_Meta field options).
	 * Yoast's post-meta watcher rebuilds its indexable when these keys change.
	 * ------------------------------------------------------------------- */

	/**
	 * @param int $post_id Post ID.
	 * @return array
	 */
	private static function read_yoast( $post_id ) {
		$raw     = get_post_meta( $post_id, self::YOAST_NOINDEX, true );
		$noindex = null;
		if ( '1' === (string) $raw ) {
			$noindex = true;
		} elseif ( '2' === (string) $raw ) {
			$noindex = false;
		}
		return array(
			'seo_title'        => self::meta_string( $post_id, self::YOAST_TITLE ),
			'meta_description' => self::meta_string( $post_id, self::YOAST_DESC ),
			'canonical'        => self::meta_string( $post_id, self::YOAST_CANONICAL ),
			'noindex'          => $noindex,
		);
	}

	/**
	 * @param int   $post_id Post ID.
	 * @param array $fields  Fields.
	 * @return true
	 */
	private static function write_yoast( $post_id, array $fields ) {
		self::write_text_meta(
			$post_id,
			$fields,
			array(
				'seo_title'        => self::YOAST_TITLE,
				'meta_description' => self::YOAST_DESC,
				'canonical'        => self::YOAST_CANONICAL,
			)
		);
		if ( array_key_exists( 'noindex', $fields ) ) {
			if ( null === $fields['noindex'] ) {
				delete_post_meta( $post_id, self::YOAST_NOINDEX );
			} else {
				update_post_meta( $post_id, self::YOAST_NOINDEX, $fields['noindex'] ? '1' : '2' );
			}
		}
		return true;
	}

	/* ---------------------------------------------------------------------
	 * Rank Math
	 *
	 * `rank_math_robots` is an array of directives, e.g. [ "index", "nofollow" ].
	 * Only the index / noindex entries are ever changed; every other directive
	 * (nofollow, noarchive, noimageindex, nosnippet, ...) is kept as stored.
	 * ------------------------------------------------------------------- */

	/**
	 * Stored Rank Math robots directives as a clean list.
	 *
	 * @param int $post_id Post ID.
	 * @return string[]
	 */
	private static function rankmath_robots( $post_id ) {
		$raw = get_post_meta( $post_id, self::RM_ROBOTS, true );
		if ( ! is_array( $raw ) ) {
			return array();
		}
		$out = array();
		foreach ( $raw as $directive ) {
			if ( is_string( $directive ) && '' !== $directive ) {
				$out[] = $directive;
			}
		}
		return array_values( array_unique( $out ) );
	}

	/**
	 * @param int $post_id Post ID.
	 * @return array
	 */
	private static function read_rankmath( $post_id ) {
		$robots  = self::rankmath_robots( $post_id );
		$noindex = null;
		if ( in_array( 'noindex', $robots, true ) ) {
			$noindex = true;
		} elseif ( in_array( 'index', $robots, true ) ) {
			$noindex = false;
		}
		return array(
			'seo_title'        => self::meta_string( $post_id, self::RM_TITLE ),
			'meta_description' => self::meta_string( $post_id, self::RM_DESC ),
			'canonical'        => self::meta_string( $post_id, self::RM_CANONICAL ),
			'noindex'          => $noindex,
		);
	}

	/**
	 * @param int   $post_id Post ID.
	 * @param array $fields  Fields.
	 * @return true
	 */
	private static function write_rankmath( $post_id, array $fields ) {
		self::write_text_meta(
			$post_id,
			$fields,
			array(
				'seo_title'        => self::RM_TITLE,
				'meta_description' => self::RM_DESC,
				'canonical'        => self::RM_CANONICAL,
			)
		);
		if ( array_key_exists( 'noindex', $fields ) ) {
			$others = array_values( array_diff( self::rankmath_robots( $post_id ), array( 'index', 'noindex' ) ) );
			if ( null === $fields['noindex'] ) {
				$robots = $others;
			} else {
				$robots = array_merge( array( $fields['noindex'] ? 'noindex' : 'index' ), $others );
			}
			if ( empty( $robots ) ) {
				delete_post_meta( $post_id, self::RM_ROBOTS );
			} else {
				update_post_meta( $post_id, self::RM_ROBOTS, $robots );
			}
		}
		return true;
	}

	/* ---------------------------------------------------------------------
	 * All in One SEO
	 *
	 * Per-post data lives in the `aioseo_posts` table and is read and written
	 * through AIOSEO's own model, the same way AIOSEO's post-list quick edit
	 * does it (getPost, set, save, then the `aioseo_insert_post` action).
	 * `robots_default` = 1 means "use the default robots settings";
	 * `robots_noindex` only applies when it is 0. The other robots_* columns
	 * are never changed.
	 * ------------------------------------------------------------------- */

	/**
	 * Whether AIOSEO's post model is usable.
	 *
	 * @return bool
	 */
	private static function aioseo_available() {
		return function_exists( 'aioseo' )
			&& class_exists( '\AIOSEO\Plugin\Common\Models\Post' )
			&& method_exists( '\AIOSEO\Plugin\Common\Models\Post', 'getPost' );
	}

	/**
	 * AIOSEO post model for a post, or WP_Error.
	 *
	 * @param int $post_id Post ID.
	 * @return object|WP_Error
	 */
	private static function aioseo_model( $post_id ) {
		try {
			$model = \AIOSEO\Plugin\Common\Models\Post::getPost( $post_id );
		} catch ( \Throwable $e ) {
			$model = null;
		}
		if ( ! is_object( $model ) ) {
			return new WP_Error( 'hui_aioseo_unavailable', 'Could not load All in One SEO data for this post.', array( 'status' => 500 ) );
		}
		return $model;
	}

	/**
	 * @param mixed $value Model property.
	 * @return string|null
	 */
	private static function string_or_null( $value ) {
		if ( ! is_string( $value ) || '' === $value ) {
			return null;
		}
		return $value;
	}

	/**
	 * @param int $post_id Post ID.
	 * @return array|WP_Error
	 */
	private static function read_aioseo( $post_id ) {
		$model = self::aioseo_model( $post_id );
		if ( is_wp_error( $model ) ) {
			return $model;
		}
		$exists  = method_exists( $model, 'exists' ) ? $model->exists() : true;
		$noindex = null;
		if ( $exists && isset( $model->robots_default ) && ! self::truthy( $model->robots_default ) ) {
			$noindex = isset( $model->robots_noindex ) && self::truthy( $model->robots_noindex );
		}
		return array(
			'seo_title'        => $exists ? self::string_or_null( isset( $model->title ) ? $model->title : null ) : null,
			'meta_description' => $exists ? self::string_or_null( isset( $model->description ) ? $model->description : null ) : null,
			'canonical'        => $exists ? self::string_or_null( isset( $model->canonical_url ) ? $model->canonical_url : null ) : null,
			'noindex'          => $noindex,
		);
	}

	/**
	 * Database booleans arrive as bool, int or numeric string.
	 *
	 * @param mixed $value Value.
	 * @return bool
	 */
	private static function truthy( $value ) {
		return true === $value || 1 === $value || '1' === $value;
	}

	/**
	 * @param int   $post_id Post ID.
	 * @param array $fields  Fields.
	 * @return true|WP_Error
	 */
	private static function write_aioseo( $post_id, array $fields ) {
		$model = self::aioseo_model( $post_id );
		if ( is_wp_error( $model ) ) {
			return $model;
		}
		try {
			$model->post_id = $post_id;
			if ( array_key_exists( 'seo_title', $fields ) ) {
				$model->title = '' === $fields['seo_title'] ? null : $fields['seo_title'];
			}
			if ( array_key_exists( 'meta_description', $fields ) ) {
				$model->description = '' === $fields['meta_description'] ? null : $fields['meta_description'];
			}
			if ( array_key_exists( 'canonical', $fields ) ) {
				$model->canonical_url = '' === $fields['canonical'] ? null : $fields['canonical'];
			}
			if ( array_key_exists( 'noindex', $fields ) ) {
				if ( null === $fields['noindex'] ) {
					$model->robots_default = true;
				} else {
					$model->robots_default = false;
					$model->robots_noindex = (bool) $fields['noindex'];
				}
			}
			$model->save();
			$failed = ! empty( $model->lastError );
		} catch ( \Throwable $e ) {
			$failed = true;
		}
		if ( $failed ) {
			return new WP_Error( 'hui_aioseo_write_failed', 'Could not save All in One SEO data for this post.', array( 'status' => 500 ) );
		}

		// AIOSEO mirrors title and description to post meta for multilingual plugins.
		if ( array_key_exists( 'seo_title', $fields ) ) {
			update_post_meta( $post_id, '_aioseo_title', wp_slash( (string) $fields['seo_title'] ) );
		}
		if ( array_key_exists( 'meta_description', $fields ) ) {
			update_post_meta( $post_id, '_aioseo_description', wp_slash( (string) $fields['meta_description'] ) );
		}

		// Same hook AIOSEO fires after its own saves (used for its SEO revisions).
		do_action( 'aioseo_insert_post', $post_id );

		return true;
	}

	/* ---------------------------------------------------------------------
	 * Fallback (no SEO plugin): HUI's own post meta, printed by HUI_Meta.
	 * `_hui_noindex`: "1" = noindex, "0" = index, missing = default.
	 * ------------------------------------------------------------------- */

	/**
	 * @param int $post_id Post ID.
	 * @return array
	 */
	public static function read_fallback( $post_id ) {
		$raw     = get_post_meta( $post_id, self::HUI_NOINDEX, true );
		$noindex = null;
		if ( '1' === (string) $raw ) {
			$noindex = true;
		} elseif ( '0' === (string) $raw ) {
			$noindex = false;
		}
		return array(
			'seo_title'        => self::meta_string( $post_id, self::HUI_TITLE ),
			'meta_description' => self::meta_string( $post_id, self::HUI_DESC ),
			'canonical'        => self::meta_string( $post_id, self::HUI_CANONICAL ),
			'noindex'          => $noindex,
		);
	}

	/**
	 * @param int   $post_id Post ID.
	 * @param array $fields  Fields.
	 * @return true
	 */
	private static function write_fallback( $post_id, array $fields ) {
		self::write_text_meta(
			$post_id,
			$fields,
			array(
				'seo_title'        => self::HUI_TITLE,
				'meta_description' => self::HUI_DESC,
				'canonical'        => self::HUI_CANONICAL,
			)
		);
		if ( array_key_exists( 'noindex', $fields ) ) {
			if ( null === $fields['noindex'] ) {
				delete_post_meta( $post_id, self::HUI_NOINDEX );
			} else {
				update_post_meta( $post_id, self::HUI_NOINDEX, $fields['noindex'] ? '1' : '0' );
			}
		}
		return true;
	}
}
