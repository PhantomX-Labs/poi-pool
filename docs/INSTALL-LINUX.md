# Linux Installation Guide — PhantomX Pool

## Prerequisites
- Ubuntu 22.04/24.04, Debian 12, or an equivalent systemd-based distribution.
- Root/sudo access.
- Node.js >= 18, npm, build-essential/gcc/g++, cmake, git (the installer attempts to install them via apt/dnf/yum).
- A synchronized PhantomX node with RPC enabled.

## Installation steps
```bash
chmod +x scripts/install.sh
sudo ./scripts/install.sh
```
Default installation directory: `/opt/phantomx-pool` (change it with `INSTALL_DIR=/path sudo -E ./scripts/install.sh`).

The installer performs the following:
1. Detects the distribution and installs dependencies.
2. Checks Node.js/npm.
3. Builds the PHR-256-YP algorithm helper (`cmake` + the original `phr_yp`).
4. Creates the `phantomx` user, data folders, and configuration.
5. Installs npm dependencies.
6. Installs the `phantomx-pool.service` systemd unit, enables it, and starts it.
7. Symlinks the `pool` CLI to `/usr/local/bin/pool`.
8. Runs an initial status check.

## Configuration
```bash
sudo nano /opt/phantomx-pool/.env
```
Set only the admin login in `.env`:
- `POOL_ADMIN_USER`
- `POOL_ADMIN_PASSWORD`

Open the Admin Panel (`http://pool.phantomx.biz.id:3000/admin`, or
`http://<SERVER_IP>:3000/admin` on the local network) and configure the coin
under **Coin Management**:
- **Node / RPC Connection**: primary RPC URL, username, password, timeout, and an optional backup node with automatic failover.
- **Pool Script Hex** (pool payout scriptPubKey, matching the PhantomX chain).
- Difficulty/reward/fee parameters.

`config/pool.yaml` keeps non-coin runtime settings such as `stratum.port` (3333) and `dashboard.port` (unified web/admin, default 3000).

Then:
```bash
pool restart
pool status
pool logs -f
```

## Service management
```bash
sudo systemctl start phantomx-pool
sudo systemctl stop phantomx-pool
sudo systemctl restart phantomx-pool
sudo systemctl status phantomx-pool
journalctl -u phantomx-pool -f
```

## Local/regtest verification harness

The systemd service above uses `config/pool.yaml`. The temporary local PoI harness
instead runs the same `bin/pool.js` with `POOL_CONFIG=/tmp/opencode/phx-live-poi/pool.yaml`;
see the "Start the pool" section of `README.md` for the full command and for the
required Core `PHANTOMX_POI_MASTER_CONF` variable. This is verification-only:
`speedtest.allow_private_clients: true` must not be enabled on a public pool.

## Update & uninstall
```bash
sudo ./scripts/update.sh
sudo ./scripts/uninstall.sh   # data is not deleted automatically
```

## Notes
- Make sure the helper is built: `algorithm/phr-256-yp/build/phr_hash`.
- If `npm install` fails to build `better-sqlite3`, install the build toolchain and retry; the pool has a JSON store fallback for basic operation, but SQLite is recommended.
- Validate read-only PoI RPC availability against a real PhantomX node before production: `getpoiinfo`, `getfinalityinfo`, `getcertificate`, `verifier_list`, `aggregator_list`, checkpoint status, and named-parameter RPC support. The PoI pool does not use `getblocktemplate` or `submitblock`.
