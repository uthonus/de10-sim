#!/usr/bin/env bash
# Chạy trọn bộ DE10-Standard Studio ở chế độ Production bằng 1 lệnh duy nhất.
# Tự động cài đặt / build nếu chưa có `dist`, sau đó mở tại http://localhost:3001
set -euo pipefail

if [ -d "$HOME/.local/opt/node/bin" ]; then
  export PATH="$HOME/.local/opt/node/bin:$PATH"
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

FORCE_BUILD=0
if [ "${1:-}" = "--build" ]; then
  FORCE_BUILD=1
fi

if [ ! -d "$ROOT/server/node_modules" ]; then
  echo "[de10-sim] Cài đặt dependencies cho server..."
  (cd "$ROOT/server" && npm install --no-audit --no-fund)
fi

if [ ! -d "$ROOT/client/node_modules" ]; then
  echo "[de10-sim] Cài đặt dependencies cho client..."
  (cd "$ROOT/client" && npm install --no-audit --no-fund)
fi

if [ "$FORCE_BUILD" -eq 1 ] || [ ! -f "$ROOT/server/dist/web/main.js" ] || [ ! -f "$ROOT/client/dist/index.html" ]; then
  echo "[de10-sim] Đang đóng gói Production Build (Server + Client)..."
  npm run build
fi

PORT="${PORT:-3001}"
fuser -k "${PORT}/tcp" >/dev/null 2>&1 || true

echo "================================================================"
echo "  DE10-Standard Web Simulator sẵn sàng tại:"
echo "  -> http://localhost:${PORT}"
echo "================================================================"
exec node "$ROOT/server/dist/web/main.js"
