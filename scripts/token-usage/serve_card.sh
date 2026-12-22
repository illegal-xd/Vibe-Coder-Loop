#!/usr/bin/env bash
# serve_card.sh — start the unified local viewer on the usage view.
#
# Usage:
#   bash scripts/token-usage/serve_card.sh [--port 8788] [--host 127.0.0.1]
#                                          [--usage-dir ~/.config/opencode/token-usage]
#
# Runtime: Bun is preferred when installed (Bun.serve + bun:sqlite, lower
# memory); Node is the fallback and also works. Override with
# VIEWER_RUNTIME=auto|bun|node, or point BUN / NODE at a specific binary.
#
# The archive defaults to ~/.config/opencode/token-usage (or
# VIBE_TOKEN_USAGE_HOME). The server reads the JSONL files on every API call,
# so the page always reflects the current log; no snapshot step is required.
# The same server also exposes the context timeline and the memory view.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
RUNTIME="${VIEWER_RUNTIME:-auto}"

pick_bin() {
  case "$RUNTIME" in
    auto)
      if command -v "${BUN:-bun}" >/dev/null 2>&1; then
        printf '%s' "${BUN:-bun}"
      elif command -v "${NODE:-node}" >/dev/null 2>&1; then
        printf '%s' "${NODE:-node}"
      fi
      ;;
    bun) command -v "${BUN:-bun}" >/dev/null 2>&1 && printf '%s' "${BUN:-bun}" ;;
    node) command -v "${NODE:-node}" >/dev/null 2>&1 && printf '%s' "${NODE:-node}" ;;
    *) printf 'ERROR VIEWER_RUNTIME must be auto, bun or node\n' >&2; exit 2 ;;
  esac
}

BIN="$(pick_bin)"
if [ -z "$BIN" ]; then
  printf 'ERROR no runtime found; install Bun or Node.js 22.5+ (memory view needs SQLite)\n' >&2
  exit 2
fi

exec "$BIN" "$ROOT/tools/viewer/server.mjs" --runtime "$RUNTIME" --open usage "$@"
