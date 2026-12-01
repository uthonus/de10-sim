#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.local/opt/node/bin:$PATH"
ROOT="/mnt/c/Users/ACER/.gemini/antigravity/scratch/de10-sim"
cd "$ROOT"

echo "=== [1/4] TypeScript Strict Check (Server + Client) ==="
npm run typecheck

echo "=== [2/4] Build Server + Verify Client Build ==="
npm --prefix server run build
if [ ! -f "$ROOT/client/dist/index.html" ]; then
  npm --prefix client run build
fi

echo "=== [3/4] Full Automated Test Suite (Server + Phase 5 Hardening + 20x WS Stress + Client) ==="
npm test

echo "=== [4/4] Single-Port Production Server Smoke Test (:3019) ==="
PORT=3019 node "$ROOT/server/dist/web/main.js" >/tmp/de10-prod-smoke.log 2>&1 &
PROD_PID=$!
trap 'kill $PROD_PID 2>/dev/null || true' EXIT

for _ in $(seq 1 120); do
  if curl -fsS http://127.0.0.1:3019/api/health >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done

HTML_BODY="$(curl -fsS http://127.0.0.1:3019/)"
printf '%s\n' "$HTML_BODY" | grep -q "Terasic DE10-Standard"
echo "  -> Static UI index.html served cleanly on :3019"

HEALTH_JSON="$(curl -fsS http://127.0.0.1:3019/api/health)"
echo "  -> /api/health: $HEALTH_JSON"
printf '%s\n' "$HEALTH_JSON" | grep -q '"liveProcessGroups":0'

kill -TERM "$PROD_PID" 2>/dev/null || true
wait "$PROD_PID" 2>/dev/null || true
trap - EXIT

LEFTOVER_TMP="$(find /tmp -maxdepth 1 \( -name 'de10-build-*' -o -name 'de10-disc-*' \) 2>/dev/null | wc -l)"
echo "  -> Leftover /tmp/de10-* directories: $LEFTOVER_TMP"
test "$LEFTOVER_TMP" -eq 0

echo "=== ALL PHASE 5 CHECKS PASSED 100% ==="
