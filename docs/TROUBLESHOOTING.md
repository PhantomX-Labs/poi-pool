# Troubleshooting — PhantomX Pool

## 1. Algorithm helper is not ready (`algorithm helper: NOT READY`)
**Symptom:** `pool status` shows the helper is not ready, and shares are rejected with "Hash error"/"phr_hash helper not ready".
**Cause:** `phr_hash` has not been built or the path is wrong.
**Solution:**
- Make sure CMake and a compiler are installed.
- Build: `cd algorithm/phr-256-yp && cmake -S . -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build -j` (Linux) or `cmake -S . -B build; cmake --build build --config Release` (Windows).
- Set `algorithm.helper_path` in `config/pool.yaml` if the binary is in a non-standard location.
- Test: `./build/phr_yp_selftest` / `phr_yp_selftest.exe`.

## 2. RPC failure / template unavailable
**Symptom:** log shows `Template refresh failed`, and `pool status` shows RPC ERR.
**Cause:** the PhantomX node is down, not synchronized, credentials are wrong, or the URL/port is wrong.
**Solution:**
- Check that the node is running and RPC is enabled; test with `curl --user user:pass --data-binary '{"jsonrpc":"1.0","id":"1","method":"getblocktemplate","params":[]}' -H 'content-type:text/plain;' http://127.0.0.1:PORT/`.
- Open the Admin Panel → **Coin Management** → **Edit Coin** → **Node / RPC Connection**. Verify the primary URL/username/password and use **Test Primary**.
- To survive a node outage, add a **Backup RPC URL** with its own credentials and set **Failover Mode** to **Automatic**, then use **Test Backup**.
- Make sure `systemd`/the service is not running as a user without network/configuration access.

## 3. Error `mining.pool_script_hex ... is required`
**Cause:** the pool needs a payout scriptPubKey for the coinbase, but converting an address to a script depends on the PhantomX chain address format.
**Solution:** determine a valid `scriptPubKey` hex for the pool payout address (e.g. from the node/wallet/chain tools) and set **Pool Script Hex** for the coin in **Coin Management**. `mining.pool_script_hex` / `rewards.pool_script_hex` in `config/pool.yaml` remain as legacy fallbacks. **Validate against a real node** so the block/coinbase is accepted.

## 4. `submitblock` rejected by the node
**Symptom:** log shows `Block rejected by node` or a submit error.
**Cause:** the block/coinbase construction does not yet match PhantomX consensus (CbTx/DIP0003 payload, smartnode/superblock/founder outputs, output order/amounts, version/extra payload, etc.). The analyzed node is Dash-derived.
**Solution:**
- Compare the block produced by the pool with blocks from `getblocktemplate`/`generatetoaddress` (regtest/testnet) on the PhantomX node.
- Adjust the builder in `lib/block.js` so the coinbase and block structure match what consensus expects.
- Test on a test/regtest network before mainnet/production. Do not claim block submission works without verification.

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
