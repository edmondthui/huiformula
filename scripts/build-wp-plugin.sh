#!/usr/bin/env bash
# Builds public/downloads/hui-connector.zip from wordpress-plugin/hui-connector.
# The zip holds one top-level folder, hui-connector/, as WordPress expects.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/wordpress-plugin/hui-connector"
OUT_DIR="$ROOT/public/downloads"
OUT="$OUT_DIR/hui-connector.zip"

if [ ! -f "$SRC/hui-connector.php" ]; then
  echo "build-wp-plugin: $SRC/hui-connector.php not found" >&2
  exit 1
fi
command -v zip >/dev/null 2>&1 || { echo "build-wp-plugin: zip is not installed" >&2; exit 1; }

mkdir -p "$OUT_DIR"
rm -f "$OUT"

# Fixed timestamps and sorted names keep the zip the same for the same source.
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
cp -R "$SRC" "$STAGE/hui-connector"
find "$STAGE" -name '.DS_Store' -delete
find "$STAGE" -exec touch -t 202601010000 {} +

(
  cd "$STAGE"
  find hui-connector -type f | LC_ALL=C sort | zip -X -q "$OUT" -@
)

VERSION="$(sed -n 's/^ \* Version:[[:space:]]*//p' "$SRC/hui-connector.php" | head -n 1)"
echo "Built $OUT (version ${VERSION:-unknown})"
