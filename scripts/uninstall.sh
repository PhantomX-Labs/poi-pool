#!/usr/bin/env bash
set -euo pipefail
INSTALL_DIR="${INSTALL_DIR:-/opt/phantomx-pool}"
SERVICE_USER="${SERVICE_USER:-phantomx}"
if [[ $EUID -ne 0 ]]; then echo "Run as root: sudo ./scripts/uninstall.sh"; exit 1; fi
echo "Stopping service..."
systemctl stop phantomx-pool.service 2>/dev/null || true
systemctl disable phantomx-pool.service 2>/dev/null || true
rm -f /etc/systemd/system/phantomx-pool.service
systemctl daemon-reload 2>/dev/null || true
rm -f /usr/local/bin/pool
echo "Data in $INSTALL_DIR is not deleted automatically. Delete it manually if desired: rm -rf $INSTALL_DIR"
echo "User $SERVICE_USER is not deleted automatically."
echo "Uninstall complete."
