#!/usr/bin/env bash
set -euo pipefail
INSTALL_DIR="${INSTALL_DIR:-/opt/phantomx-pool}"
cd "$INSTALL_DIR"
echo "Updating PhantomX Pool in $INSTALL_DIR"
if command -v git >/dev/null 2>&1 && [[ -d .git ]]; then git pull --ff-only || echo "git pull failed/skipped"; fi
npm install --omit=dev || true
npm --prefix web install || true
npm --prefix web run build || { echo "ERROR: web build failed"; exit 1; }
if command -v cmake >/dev/null 2>&1; then (cd algorithm/phr-256-yp && cmake -S . -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build -j) || echo "Algorithm helper build failed"; fi
if command -v systemctl >/dev/null 2>&1; then sudo systemctl restart phantomx-pool || systemctl restart phantomx-pool || true; else echo "Manual restart: pool restart"; fi
echo "Done. Check: pool status"
