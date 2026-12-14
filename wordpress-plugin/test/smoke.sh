#!/usr/bin/env bash
# Smoke test for the HUI Connector plugin against a local wp-env WordPress.
#
#   bash wordpress-plugin/test/smoke.sh            # yoast rankmath aioseo none
#   bash wordpress-plugin/test/smoke.sh none yoast # chosen modes
#
# Per mode: activates that SEO plugin only, creates a post, writes every
# field through POST /hui/v1/meta/<id>, reads it back, fetches the post's HTML
# and checks title, description, canonical, robots and the JSON-LD script.
# Then the site-level endpoints: redirects (served 301 on a 404 only),
# robots.txt, llms.txt and SEO title templates, each written, checked on the
# front end and put back.
# Prints "PASS <mode>" per mode. Exits non-zero on any failure. A mode whose
# SEO plugin cannot be installed prints "BLOCKED <mode>" and the script exits 2.
#
# HUI_SMOKE_KEEP=1 leaves wp-env running afterwards.
# HUI_SMOKE_WPENV=<path to a wp-env binary> skips npx on every call.
# Needs: Docker, npx, curl, jq. Uses only throwaway local credentials.
set -Eeuo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE/.."

BASE="http://localhost:8931"
WPENV=(npx --yes @wordpress/env)
# HUI_SMOKE_WPENV=/path/to/wp-env uses an installed wp-env binary instead of npx (much faster per call).
[ -n "${HUI_SMOKE_WPENV:-}" ] && WPENV=("$HUI_SMOKE_WPENV")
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
EDITOR_AUTH="$TMP/editor.hdr"
ORIG_STRUCT=""
STRUCT_CHANGED=0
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
  wp user delete hui_smoke_editor --yes >/dev/null 2>&1
  wp eval '@unlink( ABSPATH . "robots.txt" ); @unlink( ABSPATH . "llms.txt" );' >/dev/null 2>&1
  wp option delete hui_redirects hui_robots_txt hui_llms_txt >/dev/null 2>&1
  wp option update blog_public 1 >/dev/null 2>&1
  if [ "$STRUCT_CHANGED" = "1" ]; then
    wp option update permalink_structure "$ORIG_STRUCT" >/dev/null 2>&1
  fi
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

# front METHOD PATH -> sets CODE and BODY; response headers in $TMP/hdr. Redirects are not followed.
front() {
  local args=(-sS -o "$TMP/front" -D "$TMP/hdr" -w '%{http_code}' --max-time 60)
  : > "$TMP/front"
  if [ "$1" = "HEAD" ]; then args+=(--head); else args+=(-X "$1"); fi
  CODE="$(curl "${args[@]}" "$BASE$2")"
  BODY="$(cat "$TMP/front")"
}
hdr() { { grep -i "^$1:" "$TMP/hdr" || true; } | tail -n 1 | sed 's/^[^:]*:[[:space:]]*//' | tr -d '\r'; }
text_body() { jq -cn --arg t "$1" '{text:$t}'; }
physical_file() { # create|remove NAME
  if [ "$1" = "create" ]; then
    [ "$(wp_last eval "echo false === file_put_contents( ABSPATH . '$2', 'User-agent: *' . PHP_EOL . 'Disallow: /hui-physical/' . PHP_EOL ) ? 'no' : 'ok';")" = "ok" ] || fail "could not create a physical $2"
  else
    [ "$(wp_last eval "@unlink( ABSPATH . '$2' ); echo file_exists( ABSPATH . '$2' ) ? 'still' : 'gone';")" = "gone" ] || fail "could not remove the physical $2"
  fi
}
# md5 of an option without the two template keys: "<as WordPress returns it>|<as stored in the database>"
option_rest_md5() { # OPTION KEY1 KEY2
  wp_last eval "global \$wpdb; \$a = get_option( '$1' ); \$b = maybe_unserialize( \$wpdb->get_var( \"SELECT option_value FROM \$wpdb->options WHERE option_name = '$1'\" ) ); foreach ( array( '$2', '$3' ) as \$k ) { if ( is_array( \$a ) ) { unset( \$a[ \$k ] ); } if ( is_array( \$b ) ) { unset( \$b[ \$k ] ); } } echo md5( serialize( \$a ) ) . '|' . md5( serialize( \$b ) );"
}
option_raw_md5() { wp_last eval "global \$wpdb; echo md5( (string) \$wpdb->get_var( \"SELECT option_value FROM \$wpdb->options WHERE option_name = '$1'\" ) );"; }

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
wp user create hui_smoke_editor hui_smoke_editor@example.com --role=editor --porcelain >/dev/null || true
EDITOR_PW="$(wp_last user application-password create hui_smoke_editor "hui-smoke-$$" --porcelain)"
[ -n "$EDITOR_PW" ] || fail "could not create the editor application password"
make_auth hui_smoke_editor "$EDITOR_PW" "$EDITOR_AUTH"
unset PW SUB_PW AUTHOR_PW EDITOR_PW
ORIG_STRUCT="$(wp_last option get permalink_structure || true)"
[ -n "$ORIG_STRUCT" ] || fail "this test needs pretty permalinks in wp-env"


# Site-level endpoints for the current mode. $1 = a published post with no SEO fields set.
site_level() {
  local post_id="$1" got before route
  wp option delete hui_redirects hui_robots_txt hui_llms_txt >/dev/null 2>&1 || true

  # --- access: robots / llms / templates need an Administrator, redirects an Editor
  for route in robots llms templates; do
    api GET "/hui/v1/$route" "" none
    expect_code 401 "$route read without credentials"
    api POST "/hui/v1/$route" '{"text":"User-agent: *","post":"x"}' none
    expect_code 401 "$route write without credentials"
    api GET "/hui/v1/$route" "" "$EDITOR_AUTH"
    expect_code 403 "$route read as editor"
    api POST "/hui/v1/$route" '{"text":"User-agent: *","post":"x"}' "$EDITOR_AUTH"
    expect_code 403 "$route write as editor"
  done
  api GET /hui/v1/redirects "" none
  expect_code 401 "redirects read without credentials"
  api GET /hui/v1/redirects "" "$AUTHOR_AUTH"
  expect_code 403 "redirects read as author"
  api POST /hui/v1/redirects "{\"from\":\"/hui-x\",\"to\":\"$BASE/\"}" "$AUTHOR_AUTH"
  expect_code 403 "redirects write as author"
  api DELETE /hui/v1/redirects '{"from":"/hui-x"}' "$AUTHOR_AUTH"
  expect_code 403 "redirects delete as author"
  api GET /hui/v1/robots
  expect_json '.text' 'null' "an editor's refused robots write saved nothing"
  api GET /hui/v1/llms
  expect_json '.text' 'null' "an editor's refused llms write saved nothing"

  # ================= redirects =================
  local from="/hui-old-$MODE" target target_url target_path
  target="$(wp_last post create --post_type=page --post_status=publish --post_title="HUI redirect target $MODE" --post_name="hui-target-$MODE" --porcelain)"
  case "$target" in ''|*[!0-9]*) fail "could not create the redirect target page" ;; esac
  target_url="$(wp_last post list --post_type=page --post__in="$target" --field=url)"
  case "$target_url" in "$BASE"/*) ;; *) fail "unexpected target URL '$target_url'" ;; esac
  target_path="${target_url#"$BASE"}"

  api GET /hui/v1/redirects "" "$EDITOR_AUTH"
  expect_code 200 "redirects list as editor"
  expect_json '.' '[]' "redirects list starts empty"
  front GET "$from"
  expect_code 404 "old path before the redirect"

  api POST /hui/v1/redirects "$(jq -cn --arg f "$from" --arg t "$target_url" '{from:$f,to:$t}')" "$EDITOR_AUTH"
  expect_code 200 "create redirect as editor"
  expect_json '[.from, .to]' "[\"$from\",\"$target_url\"]" "create redirect"
  expect_json '.created | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$")' 'true' "redirect created time"
  api GET /hui/v1/redirects
  expect_json '[length, .[0].from, .[0].to]' "[1,\"$from\",\"$target_url\"]" "redirects list"
  before="$BODY"

  front GET "$from"
  expect_code 301 "old path is redirected"
  [ "$(hdr Location)" = "$target_url" ] || fail "redirect Location is '$(hdr Location)', expected $target_url"
  [ "$(hdr X-Redirect-By)" = "HUI Connector" ] || fail "redirect X-Redirect-By is '$(hdr X-Redirect-By)'"
  front GET "$from/?utm=1"
  expect_code 301 "old path with a trailing slash and query is redirected"
  [ "$(hdr Location)" = "$target_url" ] || fail "redirect Location (trailing slash) is '$(hdr Location)'"
  front HEAD "$from"
  expect_code 301 "HEAD on the old path is redirected"
  front POST "$from"
  [ "$CODE" != "301" ] || fail "a POST to the old path was redirected"
  front GET "/hui-nothing-$MODE"
  expect_code 404 "another missing path stays a 404"
  front GET "$target_path"
  expect_code 200 "the target page itself is served"

  # refused: other hosts, bad URLs, bad paths, loops, chains, live pages
  api POST /hui/v1/redirects "{\"from\":\"/hui-a-$MODE\",\"to\":\"https://example.com/x\"}"
  expect_code 400 "redirect to another host"
  expect_json '.code' '"hui_invalid_to"' "redirect to another host"
  api POST /hui/v1/redirects "{\"from\":\"/hui-a-$MODE\",\"to\":\"http://localhost:9999/x\"}"
  expect_code 400 "redirect to another port"
  api POST /hui/v1/redirects "{\"from\":\"/hui-a-$MODE\",\"to\":\"http://evil@localhost:8931/x\"}"
  expect_code 400 "redirect with user info"
  api POST /hui/v1/redirects "{\"from\":\"/hui-a-$MODE\",\"to\":\"http://localhost:8931.example.com/x\"}"
  expect_code 400 "redirect to a look-alike host"
  api POST /hui/v1/redirects "{\"from\":\"/hui-a-$MODE\",\"to\":\"//example.com/x\"}"
  expect_code 400 "protocol-relative redirect"
  api POST /hui/v1/redirects "{\"from\":\"/hui-a-$MODE\",\"to\":\"/relative\"}"
  expect_code 400 "relative redirect target"
  api POST /hui/v1/redirects "{\"from\":\"/hui-a-$MODE\",\"to\":\"javascript:alert(1)\"}"
  expect_code 400 "javascript: redirect target"
  api POST /hui/v1/redirects "{\"from\":\"/hui-a-$MODE\"}"
  expect_code 400 "redirect without to"
  api POST /hui/v1/redirects "{\"from\":\"/hui-a?x=1\",\"to\":\"$target_url\"}"
  expect_code 400 "from with a query string"
  api POST /hui/v1/redirects "{\"from\":\"/hui-a#x\",\"to\":\"$target_url\"}"
  expect_code 400 "from with a fragment"
  api POST /hui/v1/redirects "{\"from\":\"https://example.com/hui-a\",\"to\":\"$target_url\"}"
  expect_code 400 "from with a host"
  api POST /hui/v1/redirects "{\"from\":\"//example.com/hui-a\",\"to\":\"$target_url\"}"
  expect_code 400 "protocol-relative from"
  api POST /hui/v1/redirects "{\"from\":\"/\",\"to\":\"$target_url\"}"
  expect_code 400 "from the home page"
  api POST /hui/v1/redirects "$(jq -cn --arg t "$target_url" '{from:("/" + ("x" * 301)),to:$t}')"
  expect_code 400 "from longer than 300 characters"
  api POST /hui/v1/redirects "{\"from\":[\"/a\"],\"to\":\"$target_url\"}"
  expect_code 400 "non-string from"
  api POST /hui/v1/redirects "{\"from\":\"/hui-self-$MODE\",\"to\":\"$BASE/hui-self-$MODE/\"}"
  expect_code 409 "redirect to itself"
  expect_json '.code' '"hui_redirect_loop"' "redirect to itself"
  api POST /hui/v1/redirects "{\"from\":\"/hui-chain-$MODE\",\"to\":\"$BASE$from/\"}"
  expect_code 409 "redirect to a path that is itself redirected"
  expect_json '.code' '"hui_redirect_chain"' "redirect to a redirected path"
  api POST /hui/v1/redirects "{\"from\":\"$target_path\",\"to\":\"$BASE/\"}"
  expect_code 409 "redirect from a published page"
  expect_json '.code' '"hui_redirect_live_page"' "redirect from a published page"
  api GET /hui/v1/redirects
  [ "$BODY" = "$before" ] || fail "a refused redirect changed the list: $BODY"

  # a path another redirect points at cannot become a from
  api POST /hui/v1/redirects "{\"from\":\"hui-b-$MODE/\",\"to\":\"$BASE/hui-c-$MODE\"}"
  expect_code 200 "second redirect (from without a leading slash)"
  expect_json '.from' "\"/hui-b-$MODE\"" "from is normalized"
  api POST /hui/v1/redirects "{\"from\":\"/hui-c-$MODE\",\"to\":\"$target_url\"}"
  expect_code 409 "from that another redirect points to"
  expect_json '.code' '"hui_redirect_chain"' "from that another redirect points to"
  # upsert: same from, new target; still two entries
  api POST /hui/v1/redirects "{\"from\":\"/hui-b-$MODE\",\"to\":\"$target_url\"}"
  expect_code 200 "upsert redirect"
  api GET /hui/v1/redirects
  expect_json '[length, .[1].from, .[1].to]' "[2,\"/hui-b-$MODE\",\"$target_url\"]" "upsert kept one entry per from"
  api DELETE /hui/v1/redirects "{\"from\":\"/hui-b-$MODE\"}"
  expect_code 200 "delete second redirect"
  api GET /hui/v1/redirects
  [ "$BODY" = "$before" ] || fail "list after removing the second redirect: $BODY"

  got="$(wp db query "SELECT autoload FROM wp_options WHERE option_name = 'hui_redirects'" --skip-column-names | awk 'NF' | tail -n 1)"
  case "$got" in no|off) ;; *) fail "hui_redirects autoload is '$got', expected no/off" ;; esac

  # remove
  api DELETE /hui/v1/redirects "{\"from\":\"$from\"}" "$EDITOR_AUTH"
  expect_code 200 "delete redirect as editor"
  expect_json '.' "{\"from\":\"$from\",\"deleted\":true}" "delete redirect"
  front GET "$from"
  expect_code 404 "old path after removing the redirect"
  api DELETE /hui/v1/redirects "{\"from\":\"$from\"}"
  expect_code 200 "delete a redirect that is gone"
  expect_json '.deleted' 'false' "delete a redirect that is gone"
  api GET /hui/v1/redirects
  expect_json '.' '[]' "redirects list is empty again"
  [ "$(wp_last eval 'echo false === get_option( "hui_redirects" ) ? "gone" : "there";')" = "gone" ] || fail "hui_redirects option still exists with no redirects"

  # a stored redirect never takes over a page that exists (as after an undone slug change):
  # put one in the option directly, past the write check, and the page must still be served
  wp eval "update_option( 'hui_redirects', array( '${target_path%/}' => array( 'to' => home_url( '/' ), 'created' => '2026-01-01T00:00:00Z' ) ), false );" >/dev/null
  api GET /hui/v1/redirects
  expect_json '[length, .[0].from]' "[1,\"${target_path%/}\"]" "redirect for a live page is in the option"
  front GET "$target_path"
  expect_code 200 "a live page with a stored redirect is still served"
  [ -z "$(hdr Location)" ] || fail "a live page was redirected to '$(hdr Location)'"
  front GET "${target_path%/}"
  [ "$(hdr X-Redirect-By)" != "HUI Connector" ] || fail "a live page (no trailing slash) was redirected by HUI Connector"
  wp option delete hui_redirects >/dev/null

  # cap: 500 entries
  wp eval '$m = array(); for ( $i = 0; $i < 500; $i++ ) { $m[ "/hui-cap-" . $i ] = array( "to" => home_url( "/" ), "created" => "2026-01-01T00:00:00Z" ); } update_option( "hui_redirects", $m, false );' >/dev/null
  api POST /hui/v1/redirects "{\"from\":\"/hui-cap-new\",\"to\":\"$target_url\"}"
  expect_code 409 "501st redirect"
  expect_json '.code' '"hui_redirects_full"' "501st redirect"
  api POST /hui/v1/redirects "{\"from\":\"/hui-cap-7\",\"to\":\"$target_url\"}"
  expect_code 200 "changing a redirect while at the cap"
  api GET /hui/v1/redirects
  expect_json 'length' '500' "list at the cap"
  wp option delete hui_redirects >/dev/null
  wp post delete "$target" --force >/dev/null || true

  # ================= robots.txt =================
  local default_robots robots_text
  front GET /robots.txt
  expect_code 200 "default robots.txt"
  default_robots="$BODY"
  api GET /hui/v1/robots
  expect_code 200 "robots read"
  expect_json '.' '{"text":null,"physical":false,"discouraged":false,"serving":false}' "robots read with nothing stored"

  robots_text="$(printf '# HUI smoke %s\nUser-agent: *\nDisallow: /hui-private-%s/\nAllow: /\n\nUser-Agent: GPTBot\nCrawl-delay: 2\n\nSitemap: %s/wp-sitemap.xml' "$MODE" "$MODE" "$BASE")"
  api POST /hui/v1/robots "$(text_body "$robots_text")"
  expect_code 200 "robots write"
  expect_json '.' "$(jq -cn --arg t "$robots_text" '{text:$t,physical:false,discouraged:false,serving:true}')" "robots write"
  front GET /robots.txt
  expect_code 200 "robots.txt with stored text"
  [ "$BODY" = "$robots_text" ] || fail "robots.txt is not exactly the stored text: $BODY"
  case "$(hdr Content-Type)" in text/plain*) ;; *) fail "robots.txt Content-Type is '$(hdr Content-Type)'" ;; esac
  got="$(wp db query "SELECT autoload FROM wp_options WHERE option_name = 'hui_robots_txt'" --skip-column-names | awk 'NF' | tail -n 1)"
  case "$got" in no|off) ;; *) fail "hui_robots_txt autoload is '$got', expected no/off" ;; esac

  # refused text writes nothing
  api GET /hui/v1/robots
  before="$BODY"
  api POST /hui/v1/robots "$(text_body "$(printf 'User-agent: *\nHost: example.com')")"
  expect_code 400 "robots with an unknown directive"
  api POST /hui/v1/robots "$(text_body "$(printf '<script>alert(1)</script>\nUser-agent: *\nDisallow:')")"
  expect_code 400 "robots with a script tag"
  api POST /hui/v1/robots "$(text_body "$(printf 'User-agent: * <b>\nDisallow:')")"
  expect_code 400 "robots with markup inside a rule"
  api POST /hui/v1/robots "$(text_body "# only a comment")"
  expect_code 400 "robots with no rule"
  api POST /hui/v1/robots "$(jq -cn '{text: ("User-agent: *\n" + ("Disallow: /aaaaaaaaaaaaaaaaaaaa\n" * 200))}')"
  expect_code 400 "robots longer than 5,000 characters"
  api POST /hui/v1/robots '{"text":["User-agent: *"]}'
  expect_code 400 "non-string robots text"
  api POST /hui/v1/robots '{"other":"x"}'
  expect_code 400 "robots write without text"
  api GET /hui/v1/robots
  [ "$BODY" = "$before" ] || fail "a refused robots write changed stored values: $BODY"

  # Windows line endings and trailing spaces are normalized
  api POST /hui/v1/robots "$(text_body "$(printf 'User-agent: *  \r\nDisallow: /hui-crlf/\t\r\n\r\n')")"
  expect_code 200 "robots with CRLF"
  expect_json '.text' "$(jq -cn --arg t "$(printf 'User-agent: *\nDisallow: /hui-crlf/')" '$t')" "robots CRLF normalized"
  api POST /hui/v1/robots "$(text_body "$robots_text")"
  expect_code 200 "robots write again"

  # "Discourage search engines" on: stored, reported, but WordPress's own output stays
  wp option update blog_public 0 >/dev/null
  api GET /hui/v1/robots
  expect_json '[.discouraged, .serving, .text != null]' '[true,false,true]' "robots while search engines are discouraged"
  front GET /robots.txt
  if printf '%s' "$BODY" | grep -q "hui-private-$MODE"; then fail "stored robots.txt served while search engines are discouraged"; fi
  api POST /hui/v1/robots "$(text_body "$robots_text")"
  expect_code 200 "robots write while discouraged still stores"
  wp option update blog_public 1 >/dev/null
  front GET /robots.txt
  [ "$BODY" = "$robots_text" ] || fail "robots.txt after turning discourage off: $BODY"

  # a real robots.txt file wins: writes are refused
  physical_file create robots.txt
  api GET /hui/v1/status
  expect_json '.physicalRobotsTxt' 'true' "status sees the physical robots.txt"
  api GET /hui/v1/robots
  expect_json '[.physical, .serving]' '[true,false]' "robots read with a physical file"
  api POST /hui/v1/robots "$(text_body "$(printf 'User-agent: *\nDisallow: /hui-other/')")"
  expect_code 409 "robots write with a physical file"
  expect_json '[.code, .data.physical]' '["hui_physical_file",true]' "robots write with a physical file"
  api GET /hui/v1/robots
  expect_json '.text' "$(jq -cn --arg t "$robots_text" '$t')" "refused robots write (physical) saved nothing"
  front GET /robots.txt
  printf '%s' "$BODY" | grep -q '/hui-physical/' || fail "the physical robots.txt is not what is served: $BODY"
  physical_file remove robots.txt
  api GET /hui/v1/status
  expect_json '.physicalRobotsTxt' 'false' "status after removing the physical robots.txt"

  # reset: empty text = WordPress default again
  api POST /hui/v1/robots '{"text":""}'
  expect_code 200 "robots reset"
  expect_json '.' '{"text":null,"physical":false,"discouraged":false,"serving":false}' "robots reset"
  front GET /robots.txt
  [ "$BODY" = "$default_robots" ] || fail "robots.txt did not go back to the default: $BODY"
  [ "$(wp_last eval 'echo false === get_option( "hui_robots_txt" ) ? "gone" : "there";')" = "gone" ] || fail "hui_robots_txt option still exists after reset"

  # ================= llms.txt =================
  local llms_text llms_before_code
  front GET /llms.txt
  llms_before_code="$CODE"
  if printf '%s' "$BODY" | grep -q 'HUI smoke'; then fail "llms.txt already has HUI text before the test"; fi
  api GET /hui/v1/llms
  expect_code 200 "llms read"
  expect_json '.' '{"text":null,"physical":false,"serving":false}' "llms read with nothing stored"

  llms_text="$(printf '# HUI smoke %s\n\n> Summary with a back\\slash, "quotes" and 1 < 2 <- arrow.\n\n## Pages\n\n- [Home](%s/): the home page\n- <https://example.com/a?b=1&c=2>\n' "$MODE" "$BASE")"
  llms_text="${llms_text%$'\n'}"
  api POST /hui/v1/llms "$(text_body "$llms_text")"
  expect_code 200 "llms write"
  expect_json '.' "$(jq -cn --arg t "$llms_text" '{text:$t,physical:false,serving:true}')" "llms write"
  front GET /llms.txt
  expect_code 200 "llms.txt is served"
  [ "$BODY" = "$llms_text" ] || fail "llms.txt is not exactly the stored text: $BODY"
  [ "$(hdr Content-Type | tr 'A-Z' 'a-z')" = "text/plain; charset=utf-8" ] || fail "llms.txt Content-Type is '$(hdr Content-Type)'"
  [ "$(hdr X-Content-Type-Options)" = "nosniff" ] || fail "llms.txt X-Content-Type-Options is '$(hdr X-Content-Type-Options)'"
  front GET "/llms.txt?x=1"
  expect_code 200 "llms.txt with a query string"
  front HEAD /llms.txt
  expect_code 200 "HEAD llms.txt"
  [ "$(hdr X-Content-Type-Options)" = "nosniff" ] || fail "HEAD llms.txt lacks nosniff"
  got="$(wp db query "SELECT autoload FROM wp_options WHERE option_name = 'hui_llms_txt'" --skip-column-names | awk 'NF' | tail -n 1)"
  case "$got" in no|off) ;; *) fail "hui_llms_txt autoload is '$got', expected no/off" ;; esac

  # still served with plain permalinks (no rewrite rule of ours is involved)
  STRUCT_CHANGED=1
  wp option update permalink_structure '' >/dev/null
  [ -z "$(wp_last option get permalink_structure || true)" ] || fail "could not switch to plain permalinks"
  front GET /llms.txt
  expect_code 200 "llms.txt with plain permalinks"
  [ "$BODY" = "$llms_text" ] || fail "llms.txt with plain permalinks: $BODY"
  wp option update permalink_structure "$ORIG_STRUCT" >/dev/null
  [ "$(wp_last option get permalink_structure)" = "$ORIG_STRUCT" ] || fail "could not restore the permalink structure"
  STRUCT_CHANGED=0

  # refused text writes nothing
  api GET /hui/v1/llms
  before="$BODY"
  for bad in '<script>alert(1)</script>' 'Hello <b>bold</b>' '<<b>script>alert(1)' '<!-- comment -->' 'x </p>' '<?php echo 1;' '<HTTP://example.com/>' '<http://exa mple.com/>' '<https://example.com/<b>>' '<img src=x onerror=alert(1)>'; do
    api POST /hui/v1/llms "$(text_body "# Title
$bad")"
    expect_code 400 "llms with markup ($bad)"
  done
  api POST /hui/v1/llms "$(jq -cn '{text: ("# T\n" + ("a" * 20001))}')"
  expect_code 400 "llms longer than 20,000 characters"
  api POST /hui/v1/llms '{"text":{"a":1}}'
  expect_code 400 "non-string llms text"
  api POST /hui/v1/llms '{}'
  expect_code 400 "llms write without text"
  api GET /hui/v1/llms
  [ "$BODY" = "$before" ] || fail "a refused llms write changed stored values: $BODY"
  api POST /hui/v1/llms "$(jq -cn '{text: ("a" * 20000)}')"
  expect_code 200 "llms of exactly 20,000 characters"
  api POST /hui/v1/llms "$(text_body "$llms_text")"
  expect_code 200 "llms write again"

  # a real llms.txt file wins: writes are refused
  physical_file create llms.txt
  api GET /hui/v1/status
  expect_json '.physicalLlmsTxt' 'true' "status sees the physical llms.txt"
  api POST /hui/v1/llms "$(text_body "# Other")"
  expect_code 409 "llms write with a physical file"
  expect_json '[.code, .data.physical]' '["hui_physical_file",true]' "llms write with a physical file"
  api GET /hui/v1/llms
  expect_json '[.physical, .serving, .text]' "$(jq -cn --arg t "$llms_text" '[true,false,$t]')" "llms read with a physical file"
  front GET /llms.txt
  if printf '%s' "$BODY" | grep -q 'HUI smoke'; then fail "stored llms.txt served although a physical file exists"; fi
  physical_file remove llms.txt

  # remove
  api POST /hui/v1/llms '{"text":""}'
  expect_code 200 "llms remove"
  expect_json '.' '{"text":null,"physical":false,"serving":false}' "llms remove"
  front GET /llms.txt
  [ "$CODE" = "$llms_before_code" ] || fail "llms.txt after removal is HTTP $CODE, was $llms_before_code before the test"
  if printf '%s' "$BODY" | grep -q 'HUI smoke'; then fail "llms.txt still served after removal"; fi
  [ "$(wp_last eval 'echo false === get_option( "hui_llms_txt" ) ? "gone" : "there";')" = "gone" ] || fail "hui_llms_txt option still exists after removal"

  # ================= SEO title templates =================
  local opt key_post key_page tpl_post tpl_page original rest_before raw_before
  case "$MODE" in
    yoast)
      opt="wpseo_titles"; key_post="title-post"; key_page="title-page"
      tpl_post="%%title%% %%page%% %%sep%% %%category%% %%date%% HUITPL-$MODE"
      tpl_page="%%title%% %%sep%% %%sitename%% HUITPL-page-$MODE"
      ;;
    rankmath)
      opt="rank-math-options-titles"; key_post="pt_post_title"; key_page="pt_page_title"
      tpl_post="%title% %page% %sep% %category% %date% HUITPL-$MODE"
      tpl_page="%title% %sep% %sitename% HUITPL-page-$MODE"
      ;;
    *)
      api GET /hui/v1/templates
      expect_code 200 "templates read"
      expect_json '.' "{\"supported\":false,\"seo\":\"$MODE\"}" "templates are unsupported"
      api POST /hui/v1/templates '{"post":"%title% x"}'
      expect_code 409 "templates write where unsupported"
      expect_json '[.code, .data.supported]' '["hui_templates_unsupported",false]' "templates write where unsupported"
      return 0
      ;;
  esac

  api GET /hui/v1/templates
  expect_code 200 "templates read"
  expect_json '[.supported, .seo]' "[true,\"$MODE\"]" "templates read"
  original="$(printf '%s' "$BODY" | jq -c '{post:.post,page:.page}')"
  raw_before="$(option_raw_md5 "$opt")"
  rest_before="$(option_rest_md5 "$opt" "$key_post" "$key_page")"

  api POST /hui/v1/templates "$(jq -cn --arg p "$tpl_post" '{post:$p}')"
  expect_code 200 "post template write"
  expect_json '{post:.post,page:.page}' "$(printf '%s' "$original" | jq -c --arg p "$tpl_post" '.post = $p')" "post template write (page untouched)"
  [ "$(wp_last eval "\$o = get_option( '$opt' ); echo \$o['$key_post'];")" = "$tpl_post" ] || fail "the post template is not in $opt[$key_post]"
  fetch_html "$post_id"
  html_has "<title>[^<]*HUITPL-$MODE</title>" "the post's title uses the new template"

  api POST /hui/v1/templates "$(jq -cn --arg p "$tpl_page" '{page:$p}')"
  expect_code 200 "page template write"
  expect_json '[.post, .page]' "$(jq -cn --arg a "$tpl_post" --arg b "$tpl_page" '[$a,$b]')" "page template write (post untouched)"
  [ "$(option_rest_md5 "$opt" "$key_post" "$key_page")" = "$rest_before" ] || fail "a template write changed other keys of $opt"

  # refused templates write nothing
  api GET /hui/v1/templates
  before="$BODY"
  api POST /hui/v1/templates '{"post":"<b>%title%</b>"}'
  expect_code 400 "template with markup"
  api POST /hui/v1/templates '{"post":"fine","page":"<script>x</script>"}'
  expect_code 400 "one good and one bad template"
  api POST /hui/v1/templates '{"post":"line one\nline two"}'
  expect_code 400 "template with a newline"
  api POST /hui/v1/templates '{"post":["a"]}'
  expect_code 400 "non-string template"
  api POST /hui/v1/templates "$(jq -cn '{page: ("x" * 301)}')"
  expect_code 400 "template longer than 300 characters"
  api POST /hui/v1/templates '{"other":"x"}'
  expect_code 400 "templates write without fields"
  api GET /hui/v1/templates
  [ "$BODY" = "$before" ] || fail "a refused template write changed stored values: $BODY"

  # undo: write the previous values back; the whole option is as it was
  api POST /hui/v1/templates "$original"
  expect_code 200 "templates restore"
  expect_json '{post:.post,page:.page}' "$original" "templates restore"
  [ "$(option_rest_md5 "$opt" "$key_post" "$key_page")" = "$rest_before" ] || fail "restoring templates changed other keys of $opt"
  [ "$(option_raw_md5 "$opt")" = "$raw_before" ] || fail "$opt is not byte-identical after writing the original templates back"
  fetch_html "$post_id"
  html_lacks 'HUITPL' "the template is gone from the post's title after restoring"

  # clear: null = the SEO plugin's built-in default applies; then put the original back
  api POST /hui/v1/templates "$(jq -cn --arg p "$tpl_post" '{post:$p}')"
  expect_code 200 "post template write before clear"
  fetch_html "$post_id"
  html_has "<title>[^<]*HUITPL-$MODE</title>" "the post's title uses the HUI template before the clear"
  api POST /hui/v1/templates '{"post":null}'
  expect_code 200 "post template clear"
  expect_json '{post:.post,page:.page}' "$(printf '%s' "$original" | jq -c '.post = null')" "post template clear (page untouched)"
  fetch_html "$post_id"
  html_has '<title>[^<]+</title>' "the post still has a title with the template cleared"
  html_lacks "HUITPL-$MODE" "the HUI template text is gone from the post's title after the clear"
  api POST /hui/v1/templates "$original"
  expect_code 200 "templates restore after clear"
  expect_json '{post:.post,page:.page}' "$original" "templates restore after clear"
  [ "$(option_rest_md5 "$opt" "$key_post" "$key_page")" = "$rest_before" ] || fail "clearing a template changed other keys of $opt"
}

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
  expect_json '.version' '"1.1.0"' "status"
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

  site_level "$id"

  wp post delete "$id" --force >/dev/null || true
  echo "PASS $MODE"
}

for m in "${MODES[@]}"; do
  case "$m" in
    yoast|rankmath|aioseo|none) run_mode "$m" ;;
    *) MODE="setup"; fail "unknown mode '$m'" ;;
  esac
done

# --- uninstall removes only HUI's own exact meta keys and its three exact options (run without deleting the plugin files)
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
wp option update hui_redirects '{"/hui-u":{"to":"http://localhost:8931/","created":"2026-01-01T00:00:00Z"}}' --format=json >/dev/null
wp option update hui_robots_txt 'User-agent: *' >/dev/null
wp option update hui_llms_txt '# HUI' >/dev/null
seo_opts_before="$(option_raw_md5 wpseo_titles)|$(option_raw_md5 rank-math-options-titles)"
wp eval 'define( "WP_UNINSTALL_PLUGIN", "hui-connector/hui-connector.php" ); require WP_PLUGIN_DIR . "/hui-connector/uninstall.php";' >/dev/null
case "$uid" in ''|*[!0-9]*) fail "could not create a post (got '$uid')" ;; esac
got="$(wp_last eval "\$i = $uid; echo wp_json_encode( array( get_post_meta( \$i, '_hui_jsonld', true ), get_post_meta( \$i, '_hui_seo_title', true ), get_post_meta( \$i, '_yoast_wpseo_title', true ), get_post_meta( \$i, 'rank_math_title', true ), get_post_meta( \$i, 'xhui_other', true ), get_option( 'hui_smoke_option', null ), get_option( 'huismoke_other', null ), get_option( 'hui_redirects', null ), get_option( 'hui_robots_txt', null ), get_option( 'hui_llms_txt', null ) ) );")"
[ "$got" = '["","","keep","keep","keep","keep","keep",null,null,null]' ] || fail "uninstall result: $got"
[ "$(option_raw_md5 wpseo_titles)|$(option_raw_md5 rank-math-options-titles)" = "$seo_opts_before" ] || fail "uninstall changed an SEO plugin's title settings"
wp post delete "$uid" --force >/dev/null || true
wp option delete huismoke_other hui_smoke_option >/dev/null || true
echo "PASS uninstall"

if [ "$BLOCKED" = "1" ]; then
  echo "Some modes were BLOCKED."
  exit 2
fi
echo "All modes passed."
