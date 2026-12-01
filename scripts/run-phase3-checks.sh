#!/usr/bin/env bash
set -euo pipefail
export PATH="$HOME/.local/opt/node/bin:$PATH"
cd /mnt/c/Users/ACER/.gemini/antigravity/scratch/de10-sim/client

echo "=== Client TypeScript Strict Check ==="
npm run typecheck

echo "=== Client Unit Tests (Protocol Byte Parity & DE10 Polarity) ==="
npm test

echo "=== Client Production Build (Vite + Monaco Bundle) ==="
npm run build
