# PhantomX node ↔ pool configuration

PhantomX MiningPool runs **one coin only: PHX**. The Admin Panel coin configuration
is authoritative at runtime; `config/pool.yaml` and `.env` are fallback defaults.

## Current local/regtest harness node

- JSON-RPC: `http://127.0.0.1:18740`
- Auth: `$RPC_USER` / `$RPC_TOKEN` (HTTP Basic password; user may be any non-empty string). Use local development values only for loopback/regtest; never commit real credentials.
- Chain reported by `getblockchaininfo`: `regtest` in the current PoI verification harness. A public testnet deployment may report `testnet`; verify the chain before treating evidence as testnet evidence.
- Protocol: `phantomx`; RPC uses **named parameters**

Verify the node:

```bash
curl -u "$RPC_USER:$RPC_TOKEN" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"1.0","id":"1","method":"getblockchaininfo","params":{}}' \
  http://127.0.0.1:18740
```

## Algorithm

PhantomX mining uses **PHR-256-YP** (pool label `phr-256-yp`, miner CLI flag
`-a phr256yp`). The directory `algorithm/phr-256-yp` is retained only because it
contains the required upstream hashing source and helper (`phr_hash`); it is not a
second coin or a legacy configuration.

Build the helper with `npm run build:algo`.

## Pool settings

- Stratum: `stratum+tcp://pool.phantomx.biz.id:3333`
- Dashboard / Admin: `http://pool.phantomx.biz.id:3000`
- Payout state and contribution accounting are stored in `data/database/pool.db`.

Do **not** run PoW `getblocktemplate` / `submitblock` against a pool-authorized
PhantomX daemon. In pool-authorized PoI mode the pool only monitors the chain and
attests verified contribution; the node authorizes and finalizes blocks.

## Solo mining through the pool

```text
stratum+tcp://pool.phantomx.biz.id:3333 -u solo:<tphx_payout_address>.<worker> -p x
```

Solo jobs pay the declared `tphx` address directly and do not need `pool_script_hex`.
Shared/prop jobs require the pool payout scriptPubKey in Coin Management or
`PHX_POOL_SCRIPT_HEX` in `.env`.

## Payouts

Contributor rewards are paid in one batched `sendmany` every 10 minutes after
finality and 100 confirmations. Verifier rewards are paid by the PhantomX coinbase.
