# Troubleshooting — PhantomX Pool

## 1. Algorithm helper is not ready (`algorithm helper: NOT READY`)
**Symptom:** `pool status` shows the helper is not ready, and shares are rejected with "Hash error"/"phr_hash helper not ready".
**Cause:** `phr_hash` has not been built or the path is wrong.
**Solution:**
- Make sure CMake and a compiler are installed.
- Build: `cd algorithm/phr-256-yp && cmake -S . -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build -j` (Linux) or `cmake -S . -B build; cmake --build build --config Release` (Windows).
- Set `algorithm.helper_path` in `config/pool.yaml` if the binary is in a non-standard location.
- Test: `./build/phr_yp_selftest` / `phr_yp_selftest.exe`.

## 2. RPC failure / PhantomX monitoring unavailable
**Symptom:** `pool status` shows RPC ERR, or `/api/status.rpc.ok` is `false`.
**Cause:** the PhantomX node is down, not synchronized, credentials are wrong, or the URL/port is wrong. In PoI mode the pool is a read-only monitor; it does not request `getblocktemplate` or submit blocks.
**Solution:**
- Check that the node is running and RPC is enabled; test a read-only call such as `getblockchaininfo` or `getpoiinfo` with `curl --user user:pass --data-binary '{"jsonrpc":"1.0","id":"1","method":"getpoiinfo","params":{}}' -H 'content-type:text/plain;' http://127.0.0.1:PORT/`.
- Verify that Core was started with the matching PoI master configuration when the harness requires verifier/session attestations; otherwise logs show `poi_master_config_missing`.
- Open the Admin Panel → **Coin Management** → **Edit Coin** → **Node / RPC Connection**. Verify the primary URL/username/password and use **Test Primary**.
- To survive a node outage, add a **Backup RPC URL** with its own credentials and set **Failover Mode** to **Automatic**, then use **Test Backup**.
- Make sure `systemd`/the service is not running as a user without network/configuration access.

## 3. Error `mining.pool_script_hex ... is required`
**Cause:** the pool needs a payout scriptPubKey for the coinbase, but converting an address to a script depends on the PhantomX chain address format.
**Solution:** determine a valid `scriptPubKey` hex for the pool payout address (e.g. from the node/wallet/chain tools) and set **Pool Script Hex** for the coin in **Coin Management**. `mining.pool_script_hex` / `rewards.pool_script_hex` in `config/pool.yaml` remain as legacy fallbacks. **Validate against a real node** so the block/coinbase is accepted.

## 4. Legacy PoW block submission (not used by PhantomX PoI mode)
In PhantomX PoI mode the pool does **not** call `submitblock` or build coinbase transactions. Blocks are finalized from pool-observed PoI work, verifier attestations, and aggregator certificates recorded by Core. `getblocktemplate`/`generatetoaddress` comparisons and `lib/block.js` coinbase changes apply only to legacy PoW coin modes and are not part of the PoI verification path.

## 5. Miners cannot connect / rejected shares
- Make sure the Stratum port is open and the service is listening (`pool status`, `ss -ltnp`/`netstat`).
- Verify the miner **supports PHR-256-YP** (custom algorithm). Miners for other algorithms are not compatible.
- Login format: `wallet_address.worker_name`, password `x`.
- `Low difficulty share`: vardiff/min difficulty is too high for the miner's hashrate; lower `mining.min_difficulty/default_difficulty`.
- `Stale/Job not found`: high latency or the job changed; a small number is normal.

## 6. `npm install` fails (`better-sqlite3`)
**Cause:** a native build toolchain is required.
**Solution:** install build tools (Linux: `build-essential python3 make g++`; Windows: VS Build Tools). Retry `npm install --omit=dev`. The pool attempts a JSON store fallback if the SQLite driver fails to load, but use SQLite for production.

## 7. Dashboard is unreachable
- Check `dashboard.enabled`, host/port, and the firewall.
- Use `pool status` / `pool logs` for port-binding errors.
- API health: `http://127.0.0.1:<port>/api/status`.

## 8. Restart loop / service keeps failing
- Check the logs: `journalctl -u phantomx-pool -n 200` (Linux) or `data/logs/*` (Windows).
- Fix the cause (config, helper, RPC). `RestartSec`/limits are set in the service unit, but a broken configuration will keep failing until it is fixed.

## 9. Algorithm validation
- Run `npm test` and/or the native `phr_yp_selftest`. The official reference vectors are in `algorithm/phr-256-yp`.
- Compare the same 80-byte header hash with the node implementation (`ComputeHash/GetPOWHash`) to confirm byte order/serialization compatibility.

## 10. PoI Power is `Not Available` or appears unchanged
- PoI Power is not a live meter. It only refreshes when a fresh pool-observed
  `/api/speedtest/*` measurement is accepted by Core; the verified sample expires
  after 180 seconds. The gateway and browser worker refresh every 150 seconds and
  pace each phase over 1.2 seconds so a fast loopback link still satisfies the
  pool's 50 ms minimum observation interval.
- A speedtest needs an accepted PoI submit first so the measurement can be bound
  to a real evidence hash. Client-declared Mbps and `/api/poi/bandwidth` estimates
  are informational only.
- Local/regtest pools may set `speedtest.allow_private_clients: true`. Public pools
  must keep it `false` so a loopback benchmark is never presented as public
  throughput.
- If `startpoi` reports `ip_already_bound_to_other_address`, stop the older worker
  or use the same owner reward address for every worker on that source IP.
