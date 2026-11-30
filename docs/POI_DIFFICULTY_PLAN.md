# PoI Difficulty plan (display-only)

Status: **planned**. This document is the implementation plan and contract before any code change is made.

## Goal

Add a **PoI Difficulty** value to the pool dashboard and public API without changing the PhantomX coin consensus, Core daemon, block validation, finality model, reward split, or Stratum behaviour.

The pool already reports PoW difficulty as `not_available` in Proof of Internet mode. This feature adds a separate, explicitly labelled read-only value that explains Core's block pacing. It is a dashboard/API presentation feature only.

## Display scope

This value is displayed **only by the MiningPool web dashboard in PoI mode**, through the pool's status and active-coin stats API. It is not added to the Qt wallet, the explorer, the Stratum protocol, miner share payloads, payout records, or any PoW view. In PoW mode the unavailable form is returned.

## Consensus safety decision

No consensus-related file is changed by this feature:

- No Core daemon source, validation rule, block serialization, compact `bits` target, or reward rule is modified.
- No new Core RPC method is introduced. The pool only reads the existing `getpoiinfo` response.
- No PoW `getblocktemplate` or `submitblock` call is added. Pool-authorized operation stays read-only.
- No change to `90% PoI contributors / 10% verifiers`, the `10`-minute payout cycle, `100`-confirmation maturity, or fee tiers `2` / `4` / `6`.
- No change to session authorization, contribution accounting, verifier/aggregator certificates, or BFT `finalization_only` behaviour.
- No value shown by this feature is used as a mining target, reward weight, payout input, or scoring input.

In short, PoI Difficulty is an **observed display value**, not a consensus parameter.

## Definition

```text
PoI Difficulty = max(1, blocktime_base_ms / target_block_interval_ms)
```

- Source: Core `getpoiinfo` field `difficulty`. The pool displays the exact numeric value returned by Core; it does not calculate or infer the ratio locally. The formula below documents how Core derives that value.
- Unit: none. It is not bytes, hashrate, or percentage.
- Display format: six decimal places, for example `1.000000`.
- Meaning: the ratio between Core's configured base block interval and the current target block interval. A shorter target interval produces a larger value.
- It must be labelled and documented as **not a PoW hash target**.

### Relationship to existing values

| Value | Meaning | Rules |
| --- | --- | --- |
| `network.difficulty` | PoW network difficulty from `getblocktemplate` | Remains `null` / `not_available` in PoI mode |
| `poi_difficulty` | Core pacing ratio from `getpoiinfo` | New display-only value defined here |
| `effort.current_percent` | Elapsed time divided by target block interval | Already allowed to exceed `100%`; unchanged |
| `poi_power_display` | Aggregate verified effective throughput | Unchanged; binary byte units only |

The Core field `difficulty_availability` describes PoW difficulty availability and stays `not_available` in PoI mode. The pool must not reinterpret it. The pool introduces a distinct `poi_difficulty_availability` based only on a successful read-only Core response containing a finite, positive numeric `difficulty`.

## Data contract

These fields are added to `GET /api/status` and to the active-coin stats payload used by `GET /api/overview` and `GET /api/pool/{symbol}`.

| Field | Type | Example / fallback |
| --- | --- | --- |
| `poi_difficulty` | number or `null` | `1.0`; `null` when unavailable |
| `poi_difficulty_display` | string | `"1.000000"`; `"Not Available"` when unavailable |
| `poi_difficulty_availability` | string | `"available"` or `"not_available"` |
| `poi_difficulty_source` | string | `"core_getpoiinfo"`; `"not_available"` when unavailable |
| `poi_difficulty_formula` | string | `"max(1, blocktime_base_ms / target_block_interval_ms)"` |
| `poi_difficulty_note` | string | `"Core pacing ratio; not a PoW hash target."` |
| `poi_difficulty_inputs` | object or `null` | `{ "blocktime_base_ms": 64303, "target_block_interval_ms": 64303 }` when Core reports both |
| `poi_difficulty_reason` | string or `null` | `null` when available; reason text when unavailable |

Fail-closed rules:

1. Only emit `available` when Core returns a finite numeric `difficulty` greater than `0`.
2. If Core is unreachable, rejects the call, or returns an invalid value, emit `null`, `"Not Available"`, and `not_available`.
3. Do not use a cached value to answer after a failed read. Caching is only for successful reads and has a `5`-second TTL.
4. Do not default to `1.0` locally. The value must come from Core even when it equals `1.000000`.
5. In PoW mode, emit the unavailable form. This value is PoI-only.

## Data flow

```text
PhantomX Core getpoiinfo (read-only)
        -> pool dashboard cache (5s TTL, PoI mode only)
        -> /api/status and active-coin stats payload
        -> SSE snapshots and REST fallback
        -> web Overview Network card
```

The pool never writes this value back to Core and never stores it in the payout ledger.

## Planned UI changes

### Overview Network card

File: `web/app/page.tsx`

- Unhide the existing legacy row with `id="statsNetD"` and `tkey="networkDifficulty"`.
- Keep those identifiers unchanged so existing UI guards continue to pass.
- Change the visible label to `PoI Difficulty`.
- Render `status?.poi_difficulty_display ?? 'Not Available'`.
- Show the note `Core pacing ratio; not a PoW hash target`.

### Blocks page

File: `web/app/blocks/page.tsx`

The Blocks page is unchanged by this feature. The value is shown only in the Network card. PoW stored difficulty is not used as a fallback in PoI mode, and the current network value is never copied into historical block rows.

### Preserved UI guards

The following identifiers and hidden Qt-only rows stay unchanged:

```text
statsNetPoiPower
statsNetPoiThreshold
poiPower
poiThreshold
statsNetMeasuredDownload
statsNetMeasuredUpload
statsNetCapacityCheck
poiMeasuredDownload
poiMeasuredUpload
poiCapacityCheck
statsNetD
networkDifficulty
```

The Qt-only container keeps `data-qt-only="true"` and `aria-hidden="true"`.

## Planned implementation steps

1. Add a small cached Core `getpoiinfo` reader in `lib/dashboard.js`. It is active only for the active PoI coin and uses the existing read-only RPC configuration.
2. Map the Core response into the contract fields above in `publicStatusPayload()` and the coin stats payload.
3. Update `web/app/page.tsx` to unhide and populate the `statsNetD` row.
4. Update `docs/API.md` and `README.md` with the new display-only field contract.
5. Add tests described below.

No file under Core, `src/`, consensus, payout, Stratum, or reward configuration is part of this change.

## Test plan

### Unit / API tests

- Core returns `difficulty: "1.000000"` → `poi_difficulty_availability: "available"` and `poi_difficulty_display: "1.000000"`.
- Core returns an invalid or missing value → `not_available`, `null`, `"Not Available"`, and a reason.
- Core RPC failure → `not_available`; no cached or fabricated value is returned.
- PoW mode → the unavailable form is returned; `network_difficulty` remains the PoW-only field.
- Existing PoI Power, measurement, finality, payout, and effort assertions remain unchanged.

### UI tests

- `statsNetD` and `tkey="networkDifficulty"` are still present.
- The `statsNetD` row is no longer inside the hidden wrapper.
- Qt-only ids remain inside `data-qt-only="true"` with `aria-hidden="true"`.
- The Blocks page never backfills historical PoI rows with the current value.

### Validation commands

```bash
npm test
npm run build
git diff --check
```

## Acceptance criteria

- The Overview Network card shows a real Core-sourced PoI Difficulty or `Not Available`.
- The API contract is present on `/api/status` and the active-coin stats endpoint.
- The value is explicitly described as a pacing ratio and not a PoW hash target.
- No consensus, Core, validation, finality, reward, payout, or Stratum behaviour changes.
- All existing UI guards and tests continue to pass.

## Non-goals

- Changing the coin's difficulty adjustment algorithm.
- Adding a PoW target or hashrate display to the PoI dashboard.
- Using difficulty to change contribution units, scoring, authorization, or rewards.
- Reporting cumulative totals or client-declared capacity as difficulty.
- Making the Blocks page invent per-block difficulty history.

## Commit message for the later implementation

```text
feat(pool): show Core-sourced PoI difficulty without consensus changes

- Add display-only PoI Difficulty from read-only Core getpoiinfo.
- Fail closed to Not Available when Core is unreachable or invalid.
- Expose the value on /api/status and active-coin stats.
- Show it in the Network card only.
- Preserve hidden Qt-only rows and all existing PoI guards.
```
