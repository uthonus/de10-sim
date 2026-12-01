#!/usr/bin/env bash
# Installs the latest Node.js 22 LTS into ~/.local/opt/node (no sudo required).
# Verifies the tarball against the official SHA256 list.
set -euo pipefail

BASE="https://nodejs.org/dist/latest-v22.x"
DEST="$HOME/.local/opt"
mkdir -p "$DEST"
cd "$DEST"

SUMS="$(curl -fsSL "$BASE/SHASUMS256.txt")"
TARBALL="$(printf '%s\n' "$SUMS" | grep -o 'node-v[0-9.]*-linux-x64\.tar\.xz' | head -n1)"
echo "Downloading $TARBALL"
curl -fsSLO "$BASE/$TARBALL"
printf '%s\n' "$SUMS" | grep " $TARBALL\$" | sha256sum -c -
tar -xJf "$TARBALL"
rm -f "$TARBALL"
ln -sfn "$DEST/${TARBALL%.tar.xz}" "$DEST/node"

if ! grep -q '.local/opt/node/bin' "$HOME/.profile" 2>/dev/null; then
  echo 'export PATH="$HOME/.local/opt/node/bin:$PATH"' >> "$HOME/.profile"
fi
"$DEST/node/bin/node" -v
