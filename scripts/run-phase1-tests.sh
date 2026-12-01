#!/usr/bin/env bash
set -euo pipefail
export PATH="$HOME/.local/opt/node/bin:$PATH"
cd /mnt/c/Users/ACER/.gemini/antigravity/scratch/de10-sim/server

echo "=== TypeScript Strict Check ==="
npm run typecheck
echo "=== Unit & Verilator Integration Tests ==="
npm test
echo "=== Build Check ==="
npm run build
