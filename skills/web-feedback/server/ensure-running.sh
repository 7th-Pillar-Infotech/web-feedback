#!/usr/bin/env bash
#
# ensure-running.sh — idempotently bring the web-feedback collector up.
#
# Safe to run every time the skill is used:
#   - installs deps on first run (if node_modules is missing)
#   - does nothing if the collector is already healthy
#   - otherwise starts it detached (survives after this script exits)
#
# Env: PORT (default 4765). Logs to collector.log next to this script.

set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
PORT="${PORT:-4765}"
LOG="$DIR/collector.log"
cd "$DIR"

# A collector left running by an older version of this plugin would keep writing
# to its old folder. Stop it so this version takes over (and copies its data).
VERSIONS="$(cd "$DIR/../../../.." && pwd)"
if [ "$(basename "$VERSIONS")" = "web-feedback" ] && command -v lsof >/dev/null 2>&1; then
  OLD_PID="$(lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | head -1 || true)"
  if [ -n "$OLD_PID" ]; then
    OLD_DIR="$(lsof -a -p "$OLD_PID" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' || true)"
    case "$OLD_DIR" in
      "$DIR") ;;
      "$VERSIONS"/*/skills/web-feedback/server*)
        echo "stopping the collector from an older plugin version..."
        kill "$OLD_PID" 2>/dev/null || true
        for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$OLD_PID" 2>/dev/null || break; sleep 0.3; done ;;
    esac
  fi
fi

# Already healthy? Nothing to do.
if curl -sf "http://localhost:${PORT}/health" >/dev/null 2>&1; then
  echo "collector already running on http://localhost:${PORT}"
  exit 0
fi

# Install dependencies if any are missing. Checks each one (not just the first)
# so an existing install picks up newly-added deps like the capture engines
# (@zumer/snapdom, html2canvas) on upgrade rather than silently skipping them.
if [ ! -d node_modules/better-sqlite3 ] || [ ! -d node_modules/@zumer/snapdom ] || [ ! -d node_modules/html2canvas ]; then
  echo "installing collector dependencies..."
  npm install --no-audit --no-fund --silent
fi

# Start detached so it keeps running after this script (and the skill turn) ends.
echo "starting collector on http://localhost:${PORT}..."
nohup env PORT="${PORT}" node feedback-server.js >"${LOG}" 2>&1 &
disown || true

# Wait for it to become healthy (polls without foreground sleep).
if curl -sf --retry 30 --retry-delay 1 --retry-connrefused \
     "http://localhost:${PORT}/health" >/dev/null 2>&1; then
  echo "collector is up on http://localhost:${PORT}"
  exit 0
fi

echo "collector failed to start — see ${LOG}" >&2
exit 1
