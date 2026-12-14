#!/usr/bin/env bash
# Smoke test for the HUI Connector plugin against a local wp-env WordPress.
#
#   bash wordpress-plugin/test/smoke.sh            # yoast rankmath aioseo none
#   bash wordpress-plugin/test/smoke.sh none yoast # chosen modes
#
# Per mode: activates that SEO plugin only, creates a post, writes every
# field through POST /hui/v1/meta/<id>, reads it back, fetches the post's HTML
# and checks title, description, canonical, robots and the JSON-LD script.
# Prints "PASS <mode>" per mode. Exits non-zero on any failure. A mode whose
# SEO plugin cannot be installed prints "BLOCKED <mode>" and the script exits 2.
#
# HUI_SMOKE_KEEP=1 leaves wp-env running afterwards.
# Needs: Docker, npx, curl, jq. Uses only throwaway local credentials.
set -Eeuo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE/.."

BASE="http://localhost:8931"
WPENV=(npx --yes @wordpress/env)
MODES=("$@")
[ ${#MODES[@]} -eq 0 ] && MODES=(yoast rankmath aioseo none)

for bin in docker npx curl jq; do
  command -v "$bin" >/dev/null 2>&1 || { echo "FAIL setup: $bin is not installed"; exit 1; }
done
docker info >/dev/null 2>&1 || { echo "BLOCKED all: Docker is not running"; exit 2; }

TMP="$(mktemp -d)"
ADMIN_AUTH="$TMP/admin.hdr"
SUB_AUTH="$TMP/sub.hdr"
AUTHOR_AUTH="$TMP/author.hdr"
MODE="setup"
BLOCKED=0
CODE=""
BODY=""

wp() { "${WPENV[@]}" run cli wp "$@" 2>/dev/null | tr -d '\r'; }
wp_last() { wp "$@" | awk 'NF' | tail -n 1; }

cleanup() {
  local rc=$?
  set +e
  wp user application-password delete admin --all >/dev/null 2>&1
  wp user delete hui_smoke_sub --yes >/dev/null 2>&1
  wp user delete hui_smoke_author --yes >/dev/null 2>&1
  rm -rf "$TMP"
  if [ "${HUI_SMOKE_KEEP:-0}" != "1" ]; then
    "${WPENV[@]}" stop >/dev/null 2>&1
  fi
  exit "$rc"
}
trap cleanup EXIT

fail() { echo "FAIL $MODE: $*"; exit 1; }
trap 'echo "FAIL $MODE: command failed at line $LINENO"' ERR

# api METHOD PATH [JSON_BODY] [AUTH_HEADER_FILE|none] -> sets CODE and BODY
api() {
  local method="$1" path="$2" data="${3:-}" auth="${4:-$ADMIN_AUTH}"
  local args=(-sS -o "$TMP/body" -w '%{http_code}' -X "$method" --max-time 60)
  [ "$auth" != "none" ] && args+=(-H "@$auth")
  if [ -n "$data" ]; then
    args+=(-H 'Content-Type: application/json' --data-binary "$data")
  fi
  CODE="$(curl "${args[@]}" "$BASE/?rest_route=$path")"
  BODY="$(cat "$TMP/body")"
}

expect_code() { [ "$CODE" = "$1" ] || fail "$2: expected HTTP $1, got $CODE: $BODY"; }

# expect_json JQ_FILTER EXPECTED_JSON LABEL
expect_json() {
  local got
  got="$(printf '%s' "$BODY" | jq -c "$1" 2>/dev/null)" || fail "$3: response is not JSON: $BODY"
  [ "$got" = "$2" ] || fail "$3: expected $1 = $2, got $got"
}

fetch_html() { curl -sSL --max-time 60 "$BASE/?p=$1" -o "$TMP/page.html"; }
robots_tags() { grep -oiE "<meta[^>]*name=['\"]robots['\"][^>]*>" "$TMP/page.html" || true; }
html_has() { grep -qE -- "$1" "$TMP/page.html" || fail "$2 (pattern not found in page HTML: $1)"; }
html_lacks() { if grep -qE -- "$1" "$TMP/page.html"; then fail "$2 (pattern found in page HTML: $1)"; fi; }

make_auth() { # USER APP_PASSWORD FILE
  ( umask 077; printf 'Authorization: Basic %s\n' "$(printf '%s:%s' "$1" "$2" | base64 | tr -d '\n')" > "$3" )
}

plugin_slug() {
  case "$1" in
    yoast) echo "wordpress-seo" ;;
    rankmath) echo "seo-by-rank-math" ;;
    aioseo) echo "all-in-one-seo-pack" ;;
    *) echo "" ;;
  esac
}

echo "== starting wp-env"
"${WPENV[@]}" start >/dev/null 2>&1 || fail "wp-env start failed"

wp plugin activate hui-connector >/dev/null || true
wp option update blog_public 1 >/dev/null || true
wp plugin is-active hui-connector >/dev/null || fail "hui-connector did not activate"

PW="$(wp_last user application-password create admin "hui-smoke-$$" --porcelain)"
[ -n "$PW" ] || fail "could not create an application password"
make_auth admin "$PW" "$ADMIN_AUTH"
wp user create hui_smoke_sub hui_smoke_sub@example.com --role=subscriber --porcelain >/dev/null || true
SUB_PW="$(wp_last user application-password create hui_smoke_sub "hui-smoke-$$" --porcelain)"
[ -n "$SUB_PW" ] || fail "could not create the subscriber application password"
make_auth hui_smoke_sub "$SUB_PW" "$SUB_AUTH"
wp user create hui_smoke_author hui_smoke_author@example.com --role=author --porcelain >/dev/null || true
AUTHOR_PW="$(wp_last user application-password create hui_smoke_author "hui-smoke-$$" --porcelain)"
[ -n "$AUTHOR_PW" ] || fail "could not create the author application password"
make_auth hui_smoke_author "$AUTHOR_PW" "$AUTHOR_AUTH"
AUTHOR_ID="$(wp_last user get hui_smoke_author --field=ID)"
unset PW SUB_PW AUTHOR_PW

run_mode() {
  MODE="$1"
  local slug id title desc canon jsonld payload got
  slug="$(plugin_slug "$MODE")"
  echo "== mode $MODE"

  wp plugin deactivate wordpress-seo seo-by-rank-math all-in-one-seo-pack >/dev/null 2>&1 || true
  if [ -n "$slug" ]; then
    wp plugin install "$slug" --activate >/dev/null 2>&1 || true
    if ! wp plugin is-active "$slug" >/dev/null 2>&1; then
      echo "BLOCKED $MODE: could not install or activate $slug"
      BLOCKED=1
      return 0
    fi
    if [ "$MODE" = "rankmath" ]; then
      # Rank Math prints nothing on the front end until its setup screen is
      # connected or skipped; this is what its "Skip" button stores.
      wp option update rank_math_registration_skip 1 >/dev/null
    fi
  fi

  # --- status
  api GET /hui/v1/status
  expect_code 200 "status"
  expect_json '.plugin' '"hui-connector"' "status"
  expect_json '.version' '"1.0.0"' "status"
  expect_json '.seo' "\"$MODE\"" "status"
  expect_json '.canManageOptions' 'true' "status"
  expect_json '[.physicalRobotsTxt, .physicalLlmsTxt]' '[false,false]' "status"
  expect_json '.wp | type' '"string"' "status"

  api GET /hui/v1/status "" none
  expect_code 401 "status without credentials"
  api GET /hui/v1/status "" "$SUB_AUTH"
  expect_code 403 "status as subscriber"

  # --- a fresh post reads back as all null
  id="$(wp_last post create --post_type=post --post_status=publish --post_title="HUI smoke post $MODE" --post_content="Body text for the $MODE smoke test." --porcelain)"
  case "$id" in ''|*[!0-9]*) fail "could not create a post (got '$id')" ;; esac

  api GET "/hui/v1/meta/$id"
  expect_code 200 "read fresh post"
  expect_json '.' "{\"id\":$id,\"seo_title\":null,\"meta_description\":null,\"canonical\":null,\"noindex\":null,\"jsonld\":null}" "read fresh post"

  # --- access control
  api GET "/hui/v1/meta/$id" "" none
  expect_code 401 "read without credentials"
  api POST "/hui/v1/meta/$id" '{"seo_title":"x"}' none
  expect_code 401 "write without credentials"
  api GET "/hui/v1/meta/$id" "" "$SUB_AUTH"
  expect_code 403 "read as subscriber"
  api POST "/hui/v1/meta/$id" '{"seo_title":"x"}' "$SUB_AUTH"
  expect_code 403 "write as subscriber"
  api GET "/hui/v1/meta/999999999"
  expect_code 404 "read missing post"

  # --- only posts and pages: attachments and revisions are 404
  local att rev own
  att="$(wp_last post create --post_type=attachment --post_status=inherit --post_title="HUI smoke attachment" --porcelain)"
  rev="$(wp_last post create --post_type=revision --post_status=inherit --post_parent="$id" --post_title="HUI smoke revision" --porcelain)"
  case "$att$rev" in ''|*[!0-9]*) fail "could not create attachment/revision fixtures" ;; esac
  api GET "/hui/v1/meta/$att"
  expect_code 404 "read attachment"
  api POST "/hui/v1/meta/$att" '{"seo_title":"x"}'
  expect_code 404 "write attachment"
  api GET "/hui/v1/meta/$rev"
  expect_code 404 "read revision"
  api POST "/hui/v1/meta/$rev" '{"seo_title":"x"}'
  expect_code 404 "write revision"
  wp post delete "$att" "$rev" --force >/dev/null || true

  # --- Author: no access to other people's posts; own post takes title but not canonical / noindex
  api POST "/hui/v1/meta/$id" '{"canonical":"https://example.com/evil/"}' "$AUTHOR_AUTH"
  expect_code 403 "author canonical on another user's post"
  api POST "/hui/v1/meta/$id" '{"seo_title":"x"}' "$AUTHOR_AUTH"
  expect_code 403 "author title on another user's post"
  own="$(wp_last post create --post_type=post --post_status=publish --post_author="$AUTHOR_ID" --post_title="HUI smoke author post $MODE" --porcelain)"
  case "$own" in ''|*[!0-9]*) fail "could not create the author's post" ;; esac
  api POST "/hui/v1/meta/$own" '{"seo_title":"Author title"}' "$AUTHOR_AUTH"
  expect_code 200 "author title on own post"
  expect_json '.seo_title' '"Author title"' "author title on own post"
  api POST "/hui/v1/meta/$own" '{"canonical":"https://example.com/evil/"}' "$AUTHOR_AUTH"
  expect_code 403 "author canonical on own post"
  api POST "/hui/v1/meta/$own" '{"noindex":true}' "$AUTHOR_AUTH"
  expect_code 403 "author noindex on own post"
  api POST "/hui/v1/meta/$own" '{"seo_title":"Should not save","noindex":true}' "$AUTHOR_AUTH"
  expect_code 403 "author title plus noindex on own post"
  api GET "/hui/v1/meta/$own" "" "$AUTHOR_AUTH"
  expect_json '[.seo_title, .canonical, .noindex]' '["Author title",null,null]' "author's refused writes saved nothing"
  wp post delete "$own" --force >/dev/null || true

  # --- write every field
  title="HUI Smoke Title $MODE"
  desc="HUI smoke description for $MODE with a backslash \\ and \"quotes\"."
  canon="https://example.com/hui-canonical-$MODE/"
  jsonld="$(jq -cn --arg m "$MODE" '{"@context":"https://schema.org","@type":"Article","headline":("HUI smoke </script><b>x</b> " + $m),"url":"https://example.com/a","note":"back\\slash"}')"
  payload="$(jq -cn --arg t "$title" --arg d "$desc" --arg c "$canon" --arg j "$jsonld" '{seo_title:$t,meta_description:$d,canonical:$c,noindex:false,jsonld:$j}')"

  api POST "/hui/v1/meta/$id" "$payload"
  expect_code 200 "write all fields"
  local expected
  expected="$(jq -cn --argjson id "$id" --arg t "$title" --arg d "$desc" --arg c "$canon" --arg j "$jsonld" '{id:$id,seo_title:$t,meta_description:$d,canonical:$c,noindex:false,jsonld:$j}')"
  expect_json '.' "$expected" "write all fields (response)"
  api GET "/hui/v1/meta/$id"
  expect_code 200 "read back"
  expect_json '.' "$expected" "read back"

  # --- the page shows them
  fetch_html "$id"
  html_has "<title>HUI Smoke Title $MODE</title>" "title tag"
  html_has "<meta[^>]*name=['\"]description['\"][^>]*content=['\"]HUI smoke description for $MODE with a backslash " "meta description"
  html_has "<link[^>]*rel=['\"]canonical['\"][^>]*href=['\"]https://example.com/hui-canonical-$MODE/?['\"]" "canonical"
  if robots_tags | grep -qi 'noindex'; then fail "robots has noindex while noindex=false: $(robots_tags)"; fi
  [ "$(grep -c 'data-hui="1"' "$TMP/page.html")" = "1" ] || fail "expected exactly one HUI JSON-LD script"
  html_lacks '</script><b>x</b>' "JSON-LD must not let </script> through"
  got="$(sed -n 's/.*<script type="application\/ld+json" data-hui="1">\(.*\)<\/script>.*/\1/p' "$TMP/page.html" | head -n 1 | jq -c '[.["@type"], .headline, .note]')" || fail "printed JSON-LD does not parse"
  [ "$got" = "[\"Article\",\"HUI smoke </script><b>x</b> $MODE\",\"back\\\\slash\"]" ] || fail "printed JSON-LD has wrong content: $got"

  # --- JSON-LD only on that post's own view
  curl -sS --max-time 60 "$BASE/" -o "$TMP/home.html"
  if grep -q 'data-hui="1"' "$TMP/home.html"; then fail "JSON-LD printed on the home page"; fi

  # --- no JSON-LD while the post is password protected
  wp post update "$id" --post_password=hui-smoke-secret >/dev/null
  fetch_html "$id"
  html_lacks 'data-hui="1"' "JSON-LD printed on a locked password-protected post"
  wp post update "$id" --post_password= >/dev/null
  fetch_html "$id"
  html_has 'data-hui="1"' "JSON-LD missing after removing the post password"

  # --- noindex on
  api POST "/hui/v1/meta/$id" '{"noindex":true}'
  expect_code 200 "set noindex"
  expect_json '[.noindex, .seo_title]' "[true,\"$title\"]" "set noindex"
  fetch_html "$id"
  robots_tags | grep -qi 'noindex' || fail "robots lacks noindex after noindex=true: $(robots_tags)"

  # --- noindex must not clobber other robots settings
  case "$MODE" in
    yoast)
      [ "$(wp_last post meta get "$id" _yoast_wpseo_meta-robots-noindex)" = "1" ] || fail "Yoast noindex meta is not 1"
      wp post meta update "$id" _yoast_wpseo_meta-robots-nofollow 1 >/dev/null
      wp post meta update "$id" _yoast_wpseo_meta-robots-adv "noarchive" >/dev/null
      api POST "/hui/v1/meta/$id" '{"noindex":false}'
      expect_json '.noindex' 'false' "Yoast index"
      [ "$(wp_last post meta get "$id" _yoast_wpseo_meta-robots-noindex)" = "2" ] || fail "Yoast noindex meta is not 2"
      [ "$(wp_last post meta get "$id" _yoast_wpseo_meta-robots-nofollow)" = "1" ] || fail "Yoast nofollow was changed"
      [ "$(wp_last post meta get "$id" _yoast_wpseo_meta-robots-adv)" = "noarchive" ] || fail "Yoast advanced robots was changed"
      ;;
    rankmath)
      wp post meta update "$id" rank_math_robots '["index","nofollow","noarchive"]' --format=json >/dev/null
      api GET "/hui/v1/meta/$id"
      expect_json '.noindex' 'false' "Rank Math index read"
      api POST "/hui/v1/meta/$id" '{"noindex":true}'
      expect_json '.noindex' 'true' "Rank Math noindex"
      got="$(wp_last post meta get "$id" rank_math_robots --format=json | jq -c 'sort')"
      [ "$got" = '["noarchive","nofollow","noindex"]' ] || fail "Rank Math robots after noindex=true: $got"
      api POST "/hui/v1/meta/$id" '{"noindex":false}'
      got="$(wp_last post meta get "$id" rank_math_robots --format=json | jq -c 'sort')"
      [ "$got" = '["index","noarchive","nofollow"]' ] || fail "Rank Math robots after noindex=false: $got"
      api POST "/hui/v1/meta/$id" '{"noindex":null}'
      expect_json '.noindex' 'null' "Rank Math default"
      got="$(wp_last post meta get "$id" rank_math_robots --format=json | jq -c 'sort')"
      [ "$got" = '["noarchive","nofollow"]' ] || fail "Rank Math robots after noindex=null: $got"
      ;;
    aioseo)
      wp db query "UPDATE wp_aioseo_posts SET robots_nofollow = 1, robots_noarchive = 1, og_title = 'hui-keep-og', keywords = '[{\"label\":\"hui-keep-me\",\"value\":\"hui-keep-me\"}]' WHERE post_id = $id" >/dev/null
      api POST "/hui/v1/meta/$id" '{"noindex":false}'
      expect_json '.noindex' 'false' "AIOSEO index"
      got="$(wp db query "SELECT CONCAT_WS('|', robots_default, robots_noindex, robots_nofollow, robots_noarchive, og_title, keywords LIKE '%hui-keep-me%') FROM wp_aioseo_posts WHERE post_id = $id" --skip-column-names | awk 'NF' | tail -n 1)"
      [ "$got" = "0|0|1|1|hui-keep-og|1" ] || fail "AIOSEO row after noindex=false: $got"
      ;;
    none)
      [ "$(wp_last post meta get "$id" _hui_noindex)" = "1" ] || fail "_hui_noindex is not 1"
      api POST "/hui/v1/meta/$id" '{"seo_title":"Fish & Chips \"x\" 1 < 2"}'
      expect_code 200 "fallback title escaping"
      fetch_html "$id"
      html_has '<title>Fish &amp; Chips &quot;x&quot; 1 &lt; 2</title>' "fallback title is escaped"
      ;;
  esac

  # --- bad input is refused and writes nothing
  api GET "/hui/v1/meta/$id"
  local before="$BODY"
  api POST "/hui/v1/meta/$id" '{"seo_title":"should not be saved","canonical":"javascript:alert(1)"}'
  expect_code 400 "javascript: canonical"
  api POST "/hui/v1/meta/$id" '{"canonical":"ftp://example.com/x"}'
  expect_code 400 "ftp canonical"
  api POST "/hui/v1/meta/$id" '{"canonical":"/relative/path"}'
  expect_code 400 "relative canonical"
  api POST "/hui/v1/meta/$id" '{"seo_title":"should not be saved","jsonld":"{not json"}'
  expect_code 400 "unparseable jsonld"
  api POST "/hui/v1/meta/$id" '{"jsonld":"\"just a string\""}'
  expect_code 400 "scalar jsonld"
  api POST "/hui/v1/meta/$id" "$(jq -cn '{jsonld: ({"@type":"Thing","name":("x" * 21000)} | tojson)}')"
  expect_code 400 "oversized jsonld"
  api POST "/hui/v1/meta/$id" '{"noindex":"maybe"}'
  expect_code 400 "non-boolean noindex"
  api POST "/hui/v1/meta/$id" '{"seo_title":["a"]}'
  expect_code 400 "non-string title"
  api POST "/hui/v1/meta/$id" '{"unknown":"x"}'
  expect_code 400 "no known fields"
  api GET "/hui/v1/meta/$id"
  [ "$BODY" = "$before" ] || fail "a refused write changed stored values: $BODY"

  # --- tags in text fields are stripped
  api POST "/hui/v1/meta/$id" '{"seo_title":"Clean <script>alert(1)</script>title"}'
  expect_code 200 "tag stripping"
  expect_json '.seo_title' '"Clean title"' "tag stripping"

  # --- clear everything
  api POST "/hui/v1/meta/$id" '{"seo_title":"","meta_description":"","canonical":"","noindex":null,"jsonld":""}'
  expect_code 200 "clear all"
  expect_json '.' "{\"id\":$id,\"seo_title\":null,\"meta_description\":null,\"canonical\":null,\"noindex\":null,\"jsonld\":null}" "clear all"
  fetch_html "$id"
  html_lacks 'data-hui="1"' "JSON-LD still printed after clearing"
  html_lacks 'HUI smoke description' "description still printed after clearing"
  html_lacks 'hui-canonical' "canonical still printed after clearing"
  if robots_tags | grep -qi 'noindex'; then fail "robots still noindex after clearing: $(robots_tags)"; fi

  wp post delete "$id" --force >/dev/null || true
  echo "PASS $MODE"
}

for m in "${MODES[@]}"; do
  case "$m" in
    yoast|rankmath|aioseo|none) run_mode "$m" ;;
    *) MODE="setup"; fail "unknown mode '$m'" ;;
  esac
done

# --- uninstall removes only HUI's own exact meta keys; options are left alone (run without deleting the plugin files)
MODE="uninstall"
wp plugin deactivate wordpress-seo seo-by-rank-math all-in-one-seo-pack >/dev/null 2>&1 || true
uid="$(wp_last post create --post_type=post --post_status=draft --post_title="HUI uninstall check" --porcelain)"
wp post meta update "$uid" _hui_jsonld '{"a":1}' >/dev/null
wp post meta update "$uid" _hui_seo_title 'x' >/dev/null
wp post meta update "$uid" _yoast_wpseo_title 'keep' >/dev/null
wp post meta update "$uid" rank_math_title 'keep' >/dev/null
wp post meta update "$uid" xhui_other 'keep' >/dev/null
wp option update hui_smoke_option keep >/dev/null
wp option update huismoke_other keep >/dev/null
wp eval 'define( "WP_UNINSTALL_PLUGIN", "hui-connector/hui-connector.php" ); require WP_PLUGIN_DIR . "/hui-connector/uninstall.php";' >/dev/null
case "$uid" in ''|*[!0-9]*) fail "could not create a post (got '$uid')" ;; esac
got="$(wp_last eval "\$i = $uid; echo wp_json_encode( array( get_post_meta( \$i, '_hui_jsonld', true ), get_post_meta( \$i, '_hui_seo_title', true ), get_post_meta( \$i, '_yoast_wpseo_title', true ), get_post_meta( \$i, 'rank_math_title', true ), get_post_meta( \$i, 'xhui_other', true ), get_option( 'hui_smoke_option', null ), get_option( 'huismoke_other', null ) ) );")"
[ "$got" = '["","","keep","keep","keep","keep","keep"]' ] || fail "uninstall result: $got"
wp post delete "$uid" --force >/dev/null || true
wp option delete huismoke_other hui_smoke_option >/dev/null || true
echo "PASS uninstall"

if [ "$BLOCKED" = "1" ]; then
  echo "Some modes were BLOCKED."
  exit 2
fi
echo "All modes passed."
