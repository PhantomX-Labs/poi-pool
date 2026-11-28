# PhantomX MiningPool HTTP API

Base URL: the dashboard/port configured in `pool.yaml` (default `http://127.0.0.1:3000`).
The live machine-readable contract is always available at `GET /api/docs` (OpenAPI 3.0.3).

All responses use JSON unless marked as SSE (`text/event-stream`). Public REST calls are rate limited; SSE streams use separate connection limits. Errors return `{ "ok": false, "error": "..." }`. Admin endpoints require the session cookie created by `POST /api/admin/login`.

## Policy summary

- **PoI Power** is the aggregate verified effective throughput of online workers (`min(download, upload)` from pool-counted bytes and duration) in binary byte units. Declared capacity is configuration only and stays under `declared_capacity_bytes`.
- **PoI Threshold**, **Measured Download**, **Measured Upload**, and **Capacity Check** are Qt-wallet views only. The pool API still exposes their values for clients, but the public dashboard keeps those rows hidden in the DOM.
- Measured download/upload values are accepted only from a pool-observed probe with server-counted bytes, a SHA-256 download receipt chain, and pool-issued ping echo for RTT/jitter. The pool signs verified throughput to Core before it is reported to a wallet. Client-supplied values, loopback/private sources, forged proofs, stale results, and Core rejections return `not_available` / `null`. Authorization and rewards are unchanged.
- Starting PoI is **not** a contribution. A contribution is submitted only after a completed interval. Stop revokes pool authority; a later heartbeat cannot re-enable production.
- A PoI block requires an active pool session, contribution, verifier certificate, and BFT finalization. Finalization is `finalization_only`. Rewards are `90% PoI contributors / 10% verifiers`, with no pool subsidy.
- PoW hashrate and difficulty are not applicable in PoI mode and are reported as `not_available`.
- Separate wallet pages and their browser routes were removed. The wallet statistics API and the overview **Miner (PoI)** address lookup remain; no wallet detail page is generated.
- Separate coin pages and coin dashboard links were removed. `/api/coins` remains only to populate coin selectors; no `/coin`, `/coin/{symbol}`, or `/coins` browser page is served.
- Blocks are ordered newest-first by `height DESC, ts DESC`, never by timestamp alone. `finality_status: finalized` means BFT-finalized; `bft_role: finalization_only` means finalization attestation only, not PoW mining. They are separate response fields and separate UI columns.
- Current effort is `elapsed_seconds / target_block_interval_seconds`. With a 100-second target, a block found at 90 seconds is `90%` effort and one found at 110 seconds is `110%`; values above 100% are valid.
- The payout engine settles every `10` minutes from its recorded `last_run`. One on-chain `sendmany` transaction pays all eligible contributors in that cycle, with one batch fee. The `10%` verifier share is paid directly by the PhantomX chain coinbase and is never re-sent by the pool. Failed or ambiguous batches leave atoms in `pending_balances`; a successful batch removes them.
- The batch fee has three confirmation targets: `2` confirmations = `0.1` coin, `4` = `0.01` coin, and `6` = `0.001` coin. The default is `6`. These targets select broadcast priority only; reward maturity remains `100` confirmations. The target can be set in `payouts.confirmation_target` or with admin setting `payout_confirmation_target`.

## Public dashboard and pool endpoints

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/docs` | Live OpenAPI contract for every endpoint in this document |
| GET | `/api/events` | Global sanitized SSE stream with sequence ids |
| GET | `/api/status` | Pool/daemon status, verified PoI Power, configuration-only declared capacity, measurement availability, finality, and real current effort |
| GET | `/api/overview` | Aggregated dashboard overview for the active coin |
| GET | `/api/miners` | Miners for the active coin (`limit`, `offset`, `q`) |
| GET | `/api/workers` | Workers for the active coin (`limit`, `offset`, `q`); PoI rows include `poi_mode`, `declared_capacity_bytes`, `declared_capacity_display`, `valid_shares` (accepted contributions), `units`, and `hashrate: null` |
| GET | `/api/blocks` | Recent pool blocks (`limit`, `offset`), newest-first by height then time; finalized PoI rows include separate `finality_status: finalized` and `bft_role: finalization_only` fields |
| GET | `/api/payments` | Recent backend-recorded payments (`limit`, `offset`); an empty list means no payout was recorded, not a fabricated zero balance |
| GET | `/api/coins` | Public coin configuration for selectors; no coin page is served |
| GET | `/api/config` | Admin-safe configuration; requires admin session |
| GET | `/api/logs` | Admin log tail; requires admin session |

## Per-coin endpoints

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/pool/{symbol}` | Public pool summary for one coin |
| GET | `/api/pool/{symbol}/miners` | Miner list (`limit`, `offset`, `q`, `sort`) |
| GET | `/api/pool/{symbol}/workers` | Worker list (`limit`, `offset`, `q`, `sort`, `status`, `address`) |
| GET | `/api/pool/{symbol}/blocks` | Block list (`limit`, `offset`) |
| GET | `/api/pool/{symbol}/payments` | Payment history (`limit`, `offset`, `address`) |
| GET | `/api/pool/{symbol}/leaderboard` | Leaderboard (`type`, `limit`) |
| GET | `/api/pool/{symbol}/hashrate` | Hashrate series (`range`); not used as PoI contribution proof |
| GET | `/api/pool/{symbol}/wallet/{address}` | Wallet statistics, workers, payments, `blocks_found` (accepted blocks), `poi_mode` for PoI reward wallets, recorded `immature_balance`, `paid`, `pending_balance`, and `payout_schedule` |
| GET | `/api/pool/{symbol}/wallet/{address}/hashrate` | Wallet/worker hashrate series (`range`, `worker`) |
| GET | `/api/pool/{symbol}/events` | Coin-scoped sanitized SSE stream |

## Proof of Internet endpoints

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/poi/info` | PoI mode, epoch, reward model, verifier quorum, finality role |
| GET | `/api/poi/stats` | Rolling contribution rates and cumulative accounting totals |
| GET | `/api/poi/workers` | PoI workers (`limit`, `offset`) |
| GET | `/api/poi/worker` | One worker by `worker_id`, including verified measurement fields |
| GET | `/api/poi/series` | Contribution-unit series (`range`, `coin_id`) |
| GET | `/api/poi/size` | Active worker count and declared pool capacity |
| POST | `/api/poi/capacity` | Legacy declared-capacity metadata update; never sets measured throughput |
| POST | `/api/poi/register` | Authenticated worker registration; not a contribution or authorization |
| POST | `/api/poi/submit` | Attested share submission; requires certificate and valid session |
| POST | `/api/poi/offline` | Mark worker offline, revoke session authority, and withdraw its Core measurement attestation |

## LibreSpeed-compatible pool-observed probe

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/speedtest/config` | Probe limits and configuration |
| POST | `/api/speedtest/session` | Authenticated, address-bound session (`worker_id`, `auth_token`) |
| GET | `/api/speedtest/garbage` | Pool-generated random download payload (`session`, `ckSize`) |
| GET | `/api/speedtest/empty` | Download acknowledgement probe (`session`) |
| POST | `/api/speedtest/empty` | Upload body counted by the pool (`session`) |
| GET | `/api/speedtest/ping` | Receive a pool-issued ping token (`session`) |
| POST | `/api/speedtest/ping` | Echo the token for pool-measured RTT/jitter (`session`) |
| POST | `/api/speedtest/finish` | Verify receipt proof, attest pool-computed bytes/sec to Core, and publish verified values |

Session TTL is `120000` ms. Upload body cap is `64 MiB`. At least `128 KiB` must be observed in each direction. Private/loopback sources are rejected by default, so a local loopback probe correctly yields `poi_measurement_status: not_available`.

## Wallet-driven Miner (PoI) panel

The public dashboard's **Miner (PoI)** card stays in an explicit `no miner` state until a wallet address is entered. It then calls `/api/pool/{symbol}/wallet/{address}` and maps real pool data:

| UI row | API field | Fallback |
| --- | --- | --- |
| Workers | `workers_online / workers_count` | `no miner` before lookup |
| Immature | `immature_balance` | Wallet share of finalized pool blocks below `100` confirmations; `Not Available` when live tip or contribution units are missing |
| Balance | `pending_balance` | `Not Available` when null |
| Paid | `paid` | Sum of recorded successful `sendmany` payments; `0` when none are recorded |
| Shares | `valid_shares` | `Not Available` when null |
| Solo blocks found | `blocks_found` | `Not Available` when null |
| Next payment | `payout_schedule.next_payment_at` | `Not Available` until a cycle is recorded |

`blocks_found` counts only `status: accepted` pool blocks attributed to that wallet. PoI reward addresses are resolved from `poi_workers` and accepted `poi_shares` (`poi_mode: true`, `units`); they do not need a legacy PoW miner row. PoI shares have no stale state, so `stale_shares` stays `null`. Pending, immature, and paid balances come from the recorded payout ledger, finalized block heights, and recorded payments rather than PoW share estimates. The entered address is remembered locally in the browser; no wallet value is fabricated when the API returns `404` or a visibility `403`.

## Finalized PoI block recording

`lib/poi-block-sync.js` reads the node once per minute and after startup. For each height up to the daemon-reported finalized height (bounded by `poi_block_sync.max_blocks`, default 1000), it records a block only when `getblockhash`, `getpoiblockbinding`, and `getblockreward` all return real data. `db.recordPoiBlock()` is idempotent by coin/hash, so restarts do not duplicate rows. The recorded reward is `poi_atoms + verifier_atoms`; the separate `subsidy_atoms` field is not added again.

A newly finalized block from `POST /api/poi/submit` is recorded through the same path using the real binding returned by the verifier/BFT flow. Blocks without a pool binding or without finality are never shown as pool blocks.

The payout cycle runs in the unified pool process every `10` minutes, scheduled from its recorded `last_run`. Each PhantomX coinbase pays `90%` of the block reward to the pool's configured `reward.pool_poi_address` and `10%` directly to an online registered verifier address. The pool distributes only that contributor share from finalized pool blocks with at least `100` confirmations, by real contribution units. The Blocks page `Contributor` cell shows this pool POI reward address, not the worker payout address. Contributor payouts go to `poi_workers.address`; a worker id such as `<address>.qt-wallet` is never used as a payout address. A malformed reward address is rejected before batching so it cannot invalidate every genuine recipient; its amount stays pending and is audited without a payment row or txid. The pool's own `pool_poi_reward_address` is also excluded from `sendmany` recipients: the pool keeps its own share instead of sending it to itself. A change output may still return unspent wallet value to that address; change is not a payout and is never recorded as one. Verifier addresses are never added to the pool batch, because that would pay them twice and would require the pool wallet to spend coins it does not hold. Only registered verifiers with a fresh heartbeat are eligible; the daemon's `reward.verifier_address`/`reward.verifier_addresses` allowlist and `reward.verifier_rolling` setting control the 1-based rotation over online verifiers. All contributor recipients in one cycle are paid by a single on-chain `sendmany` transaction with one fee, not sequential per-address sends. The fee tier targets `2`, `4`, or `6` confirmations at `0.1`, `0.01`, or `0.001` coin per batch respectively; the default is `6`. This is not a maturity change: maturity remains `100` confirmations. A successful batch removes the settled amount from `pending_balances`; a failed or ambiguous batch keeps it pending for a later cycle and records a `failed` attempt with no txid. Height `1` is excluded because PhantomX genesis has no spendable contributor UTXO. Until a block matures, `/api/payments` is an empty list and the Payments page shows the real payout state instead of an invented balance.

## Payout and realtime endpoints

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/payout/status` | PPLNS window status and PoI reward split, including `schedule` (`interval_ms: 600000`, `next_payment_at`, `fee_tier`), `fee_tiers`, `pending_balances`, and the last recorded cycle results |
| GET | `/api/realtime/status` | SSE connection state and degraded REST fallback state |

## Admin endpoints

All admin endpoints require the session cookie from `POST /api/admin/login`.

| Method | Path | Description |
| --- | --- | --- |
| POST | `/api/admin/login` | Create an admin session |
| POST | `/api/admin/logout` | End the admin session |
| GET | `/api/admin/session` | Inspect the current session |
| GET | `/api/admin/dashboard` | Admin dashboard aggregates |
| GET / POST | `/api/admin/coins` | List or update coins |
| POST | `/api/admin/rpc/test` | Test a configured daemon RPC endpoint |
| GET / POST | `/api/admin/fees` | Read or update fee configuration |
| GET / POST | `/api/admin/settings` | Read or update admin settings |
| GET | `/api/admin/logs` | Read admin logs |
| POST | `/api/admin/logs/clear` | Clear admin logs |
| GET / POST | `/api/admin/users` | List or create admin users |
| GET | `/api/admin/monitoring` | Monitoring snapshot |
| GET | `/api/admin/payments` | Admin payment list |
| GET | `/api/admin/miners` | Admin miner list |
| GET | `/api/admin/workers` | Admin worker list |

## Explorer API

The separate Explorer backend publishes its own live contract at `GET /api/docs` and its versioned read APIs under `/api/v1`, including `/api/v1/poi/stats`. See `explorer/docs/EXPLORER_API_SPEC.md` in the explorer repository for the complete explorer contract.
