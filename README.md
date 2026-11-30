# PhantomX MiningPool

> The pool never creates blocks itself. It measures contribution, attests verified throughput to Core, and distributes only finalized, matured contributor rewards.

PhantomX MiningPool is the pool-side service for PhantomX Proof of Internet (PoI). It registers workers, counts real contribution units, runs server-side throughput probes, signs verified measurements to Core, tracks verifier/aggregator/BFT finality from Core, and batches contributor payouts. The public dashboard and API expose only observed evidence and explicit `not_available` values.

## Summary

PoI authorization is session-bound. Starting PoI is not a contribution; a contribution is counted only after a completed interval. Stop revokes pool authority, and a later heartbeat cannot re-enable production. In pool-authorized operation the pool uses read-only PhantomX RPC monitoring; it does not call PoW `getblocktemplate` or `submitblock`. A block is eligible for settlement only when Core reports an active pool session, verified contribution, verifier attestation, aggregator certificate, and BFT finalization with `bft_role: finalization_only`.

Live PoI Power is the sum of `min(download, upload)` across online workers with fresh, pool-observed samples. Samples expire after 180 seconds; the current gateway and browser worker refresh them every 150 seconds with paced 1.2-second phases. Future timestamps beyond the 30-second tolerance, loopback/private probes, forged receipts, client-declared Mbps, and Core rejections are never presented as measured values. Declared capacity is configuration-only and is never live throughput or PoI Power; `PoI Threshold` stays `not_available`, and cumulative counters remain internal/Qt accounting rather than public live speed. Workers unseen for more than five minutes disappear from public rosters and counts, but they remain in accounting for already-earned rewards and reappear when they check in again.

Rewards are `90% PoI contributors / 10% verifiers` with no pool subsidy. The verifier share is paid directly by the PhantomX coinbase; the pool sends only the contributor share in one batched `sendmany` every 10 minutes after 100 confirmations. Fee targets `2`/`4`/`6` set per-batch fees of `0.1`/`0.01`/`0.001` coin and change broadcast priority only. Malformed reward addresses are rejected before batching and stay pending with an audit result; failed attempts keep their atoms pending and never show a fabricated txid. Payment History shows `Time`, `Wallet`, `Amount`, `Status`, and `Transaction`, with an explicit reason when a transaction is unavailable.

The public dashboard hides Qt-only rows, cumulative totals, empty panels, separate coin pages, and wallet detail pages; the underlying APIs remain for clients and selectors. Blocks are ordered by `height DESC, ts DESC`, effort is `elapsed / target_block_interval_seconds` and may exceed `100%`, and all natural-language documentation and UI text are English-only. PoI Difficulty is a separate display-only Core pacing ratio (`max(1, blocktime_base_ms / target_block_interval_ms)`); it is shown only by the PoI pool dashboard, formatted from the exact numeric Core value without local calculation, is not a PoW hash target, and does not change consensus, authorization, scoring, or rewards. It reports `Not Available` when Core cannot be read. Runtime versions and installation steps are unchanged below. For node/RPC settings, see [docs/PHANTOMX-NODE.md](docs/PHANTOMX-NODE.md). For the complete HTTP API, see [docs/API.md](docs/API.md) or query the running service at `GET /api/docs` (OpenAPI 3.0.3). The implementation plan is in [docs/POI_DIFFICULTY_PLAN.md](docs/POI_DIFFICULTY_PLAN.md).

## Endpoints and coin identity

- Advertised Stratum host (production target only): `stratum+tcp://pool.phantomx.biz.id:3333`
- Dashboard / Admin (production target only): `http://pool.phantomx.biz.id:3000`
- Configured coin symbol: `PHX`; Core RPC protocol: `phantomx`

These public endpoints are deployment targets, not part of the local verification harness. The current local harness uses loopback endpoints and is not a public exposure claim.
- Algorithm required by PhantomX: `phr-256-yp`; it is not evidence for PoI authorization or rewards

Set `pool.public_host` in `config/pool.yaml` to change the advertised host. PoI authorization and contribution accounting use the pool session/API path, not PoW `getblocktemplate` or `submitblock`.

## Versions

| Component | Version | Notes |
| --- | --- | --- |
| Node.js | **22.x** (minimum **18.x**) | Tested with `v22.22.1` |
| npm | **9.x** (minimum **9.x**) | Bundled with Node.js; tested with `9.2.0` |
| SQLite (`better-sqlite3`) | **11.x** | Embedded database; no separate server to install |

## Installation

### 1. Install Node.js and npm

Ubuntu / Debian (NodeSource):

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v
npm -v
```

Windows / macOS:

- Download and install the Node.js 22 LTS installer from <https://nodejs.org/>.
- npm is included with Node.js.

### 2. Install build tools

Required for the native `better-sqlite3` module and the `phr_hash` helper.

Ubuntu / Debian:

```bash
sudo apt-get update
sudo apt-get install -y build-essential python3 cmake git
```

Windows:

- Install Visual Studio Build Tools with the C++ workload.
- Install CMake from <https://cmake.org/download/>.

### 3. Install project dependencies

```bash
git clone <repository-url> pool
cd pool
npm install
```

`npm install` also installs the web dependencies through the `postinstall` script.

### 4. Build the project

```bash
npm run build:algo   # builds the PHR-256-YP helper required by PhantomX
npm run build        # builds the Next.js web application
```

### 5. Start the pool

```bash
npm start
```

Or run it directly:

```bash
node bin/pool.js start --foreground
```

For a temporary local/regtest harness, point the pool at a non-committed config
instead of editing `config/pool.yaml`. In this environment `$POOL_CONFIG` is
`/tmp/opencode/phx-live-poi/pool.yaml`:

```bash
POOL_CONFIG=$POOL_CONFIG \
  node bin/pool.js start --foreground
```

That harness config sets `speedtest.allow_private_clients: true` only so loopback
measurements can be verified locally. Public pools must leave it `false`; a local
benchmark must never become public PoI Power.

A non-loopback `dashboard.host` or `stratum.host` is treated as a public bind.
`loadConfig()` refuses to start a public bind unless
`verification.core_identity_seed_hex` (or `PHX_CORE_IDENTITY_SEED_HEX`) is a
valid 32-byte Ed25519 seed, an operator-managed session secret replaces the
local development default, all verifier/aggregator keys are configured, and
private speed-test clients stay disabled. Code defaults bind only to
`127.0.0.1`; public exposure remains a separate deployment gate and does not
change mainnet status.

The PhantomX Core process used by
that harness also needs its PoI master configuration loaded at startup (`$PHANTOMX_POI_MASTER_CONF`, `/tmp/opencode/phx-live-poi/poi-master.conf` in this environment):

```bash
PHANTOMX_POI_MASTER_CONF=$PHANTOMX_POI_MASTER_CONF phantomxd ...
```

Without that variable Core logs `poi_master_config_missing` and rejects pool
measurement/session attestations. Only one owner reward address may use a given
source IP; several workers/machines may share one wallet, but a second address on
the same IP is rejected with `ip_already_bound_to_other_address`.

The dashboard and admin panel are then available at:

- Local dashboard: `http://127.0.0.1:3000`
- Admin panel: `http://localhost:3000/admin/login`

### PhantomX daemon RPC

Set the real daemon endpoint before starting the pool. The committed YAML keeps environment placeholders so no secret or machine-specific URL is stored in Git:

```bash
export PHX_RPC_URL=http://127.0.0.1:18740
export PHX_RPC_USER=u
export PHX_RPC_PASSWORD=replace-with-the-daemon-token
```

A coin RPC configured in the Admin Panel overrides these defaults at runtime. PhantomX mode is read-only monitoring: the pool reads chain height, tip, finality, certificate, reward, PoI difficulty, and checkpoint/resync state from Core using named JSON-RPC parameters. It never asks Core to generate or submit blocks. `/api/status.rpc.ok` is true only when a Core call actually succeeded; `network.synced` also requires a real height. See [docs/API.md](docs/API.md#phantomx-daemon-rpc-reads) for the full contract.

### Automated installers

Linux:

```bash
chmod +x scripts/install.sh
sudo ./scripts/install.sh
```

Windows (PowerShell as Administrator):

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\scripts\install.ps1
```