#!/usr/bin/env bash
# Starts both the Fastify Verilator Backend (:3001) and Vite Frontend (:5173).
set -euo pipefail

export PATH="$HOME/.local/opt/node/bin:$PATH"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Free ports 3001 and 5173 if an older instance is still running
fuser -k 3001/tcp >/dev/null 2>&1 || true
fuser -k 5173/tcp >/dev/null 2>&1 || true

cleanup() {
  trap - EXIT INT TERM
  kill 0 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "Starting DE10-Standard Sim Backend on http://localhost:3001 ..."
(cd "$ROOT/server" && npm run dev) &

echo "Starting DE10-Standard Studio Frontend on http://localhost:5173 ..."
(cd "$ROOT/client" && npm run dev) &

wait
