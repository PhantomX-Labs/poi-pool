#!/usr/bin/env bash
set -euo pipefail

# PhantomX Pool installer (Linux)
# Run: chmod +x scripts/install.sh && sudo ./scripts/install.sh

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALL_DIR="${INSTALL_DIR:-/opt/phantomx-pool}"
SERVICE_USER="${SERVICE_USER:-phantomx}"

echo "== PhantomX Pool Installer (Linux) =="
if [[ $EUID -ne 0 ]]; then
  echo "Please run as root: sudo ./scripts/install.sh"; exit 1
fi

# 1) Detect distro
if [[ -f /etc/os-release ]]; then . /etc/os-release; echo "Distro: ${ID:-unknown} ${VERSION_ID:-}"; else echo "Unable to detect distribution (/etc/os-release not found)"; fi

# 2) Install dependencies (best-effort)
install_deps() {
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -y
    apt-get install -y curl ca-certificates build-essential cmake git python3 || true
    # Node.js 18+ (NodeSource if needed)
    if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | sed 's/v//' | cut -d. -f1)" -lt 18 ]]; then
      echo "Installing Node.js LTS..."
      curl -fsSL https://deb.nodesource.com/setup_lts.x | bash - || true
      apt-get install -y nodejs || true
    fi
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y curl ca-certificates gcc gcc-c++ make cmake git python3 nodejs npm || true
  elif command -v yum >/dev/null 2>&1; then
    yum install -y curl ca-certificates gcc gcc-c++ make cmake git python3 nodejs npm || true
  else
    echo "Warning: unrecognized package manager. Make sure node>=18, npm, build-essential/gcc, and cmake are installed."
  fi
}
echo "[1/12] Checking/installing dependencies..."
install_deps

echo "[2/12] Checking runtime..."
command -v node >/dev/null 2>&1 || { echo "ERROR: node not found."; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "ERROR: npm not found."; exit 1; }
NODE_MAJOR="$(node -v | sed 's/v//' | cut -d. -f1)"
if [[ "$NODE_MAJOR" -lt 18 ]]; then echo "ERROR: Node.js >= 18 is required (found $(node -v))."; exit 1; fi
echo "Node: $(node -v), npm: $(npm -v)"

# 3) Copy/install files
echo "[3/12] Copying files to ${INSTALL_DIR}..."
mkdir -p "$INSTALL_DIR"
# copy project contents
rsync -a --exclude 'node_modules' --exclude 'algorithm/phr-256-yp/build' --exclude 'data/database/*.db*' "$ROOT_DIR/" "$INSTALL_DIR/" 2>/dev/null || cp -a "$ROOT_DIR/." "$INSTALL_DIR/"

# 4) Create user
echo "[4/12] Creating service user ${SERVICE_USER}..."
if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --home "$INSTALL_DIR" --shell /usr/sbin/nologin "$SERVICE_USER" || useradd --system --home "$INSTALL_DIR" --shell /bin/false "$SERVICE_USER" || true
fi

# 5) Install npm deps (root + web) and build the unified web app
echo "[5/12] npm install (root + web) and web build..."
cd "$INSTALL_DIR"
npm install --omit=dev || { echo "Warning: npm install failed (the better-sqlite3 build may require a toolchain). Install the build tools and try again."; }
npm --prefix web install || { echo "ERROR: failed to install web dependencies."; exit 1; }
npm --prefix web run build || { echo "ERROR: failed to build the web application on port 3000."; exit 1; }

echo "[6/12] Building algorithm helper (PHR-256-YP)..."
if command -v cmake >/dev/null 2>&1; then
  (cd algorithm/phr-256-yp && cmake -S . -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build -j) || echo "Warning: helper build failed. Make sure the compiler/cmake are available, then run: npm run build:algo"
else
  echo "Warning: cmake not found, helper not built. Share verification requires phr_hash."
fi

# 7) Data dirs & config
echo "[7/12] Preparing data directories and configuration..."
mkdir -p "$INSTALL_DIR/data/database" "$INSTALL_DIR/data/logs"
if [[ ! -f "$INSTALL_DIR/config/pool.yaml" ]]; then echo "ERROR: config/pool.yaml not found."; exit 1; fi
# Admin login only; coin node RPC is configured in the Admin Panel.
if [[ ! -f "$INSTALL_DIR/.env" ]]; then
  cp "$INSTALL_DIR/.env.example" "$INSTALL_DIR/.env" || true
  echo "Edit $INSTALL_DIR/.env and set POOL_ADMIN_USER / POOL_ADMIN_PASSWORD for the admin login."
fi

# 8) Permissions
echo "[8/12] Setting permissions..."
chown -R "$SERVICE_USER":"$SERVICE_USER" "$INSTALL_DIR/data" "$INSTALL_DIR/config" 2>/dev/null || true
chown "$SERVICE_USER":"$SERVICE_USER" "$INSTALL_DIR/.env" 2>/dev/null || true
chmod 750 "$INSTALL_DIR/config" || true
chmod 640 "$INSTALL_DIR/config/pool.yaml" || true
chmod 600 "$INSTALL_DIR/.env" 2>/dev/null || true
chmod +x "$INSTALL_DIR/bin/pool" "$INSTALL_DIR/bin/pool.js" || true

# 9) systemd service
echo "[9/12] Installing systemd service..."
if command -v systemctl >/dev/null 2>&1; then
  cp "$INSTALL_DIR/service/phantomx-pool.service" /etc/systemd/system/phantomx-pool.service
  # adjust WorkingDirectory if custom INSTALL_DIR
  sed -i "s|/opt/phantomx-pool|$INSTALL_DIR|g" /etc/systemd/system/phantomx-pool.service || true
  systemctl daemon-reload
  systemctl enable phantomx-pool.service || true
else
  echo "Warning: systemctl not available; skipping service installation."
fi

# 10) CLI symlink
echo "[10/12] Installing the 'pool' command..."
ln -sf "$INSTALL_DIR/bin/pool" /usr/local/bin/pool || true

# 11) Start service
echo "[11/12] Starting service..."
if command -v systemctl >/dev/null 2>&1; then
  systemctl restart phantomx-pool.service || systemctl start phantomx-pool.service || echo "Warning: failed to start service. Check: journalctl -u phantomx-pool -n 100"
  sleep 2
  systemctl --no-pager --full status phantomx-pool.service || true
else
  echo "systemd is not available; run manually: pool start"
fi

# 12) Health checks
echo "[12/12] Health checks..."
echo "- Stratum port: $(grep -E '^\s*port:' "$INSTALL_DIR/config/pool.yaml" | head -n1 || echo 'see config')"
echo "- Dashboard: $(grep -n 'dashboard:' -n "$INSTALL_DIR/config/pool.yaml" >/dev/null 2>&1 && echo 'enabled (check the port in config)' || echo 'check config')"
echo "- RPC: configure the coin node (primary/backup) in the Admin Panel under Coin Management."
echo ""
echo "Done. Next steps:"
echo "  1) Edit $INSTALL_DIR/.env and set POOL_ADMIN_USER / POOL_ADMIN_PASSWORD (admin login only)"
echo "  2) Open the Admin Panel and configure the coin node RPC in Coin Management (primary + backup)"
echo "  3) Set mining.pool_script_hex per coin in Coin Management according to the PhantomX chain"
echo "  4) pool restart && pool status"
echo "  5) Open the dashboard on the configured port"
echo ""
echo "IMPORTANT: Verify the RPC connection, block template, and submitblock against a real PhantomX node before production."
