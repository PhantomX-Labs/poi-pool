'use strict';

const assert = require('assert');
const {createPoiBlockSync} = require('../lib/poi-block-sync');

const coin = {id: 7, symbol: 'PHX', name: 'PhantomX'};
const hashes = {
  1: 'a'.repeat(64),
  2: 'b'.repeat(64),
  3: 'c'.repeat(64),
  4: 'd'.repeat(64),
};
const calls = [];
const rpc = {
  async callRpcAsync(cfg, method, params) {
    calls.push({method, params});
    if (method === 'getblockchaininfo') return {blocks: 4};
    if (method === 'getfinalityinfo') return {finalized_height: 3, finality_status: 'pending_attestation'};
    if (method === 'getblockhash') return {blockhash: hashes[params.height]};
    if (method === 'getpoiblockbinding') {
      if (params.block_hash === hashes[2]) throw new Error('no pool-authorized binding for this block');
      return {
        session_worker_id: `worker-${params.block_hash.slice(0, 4)}`,
        reward_address: `address-${params.block_hash.slice(0, 4)}`,
      };
    }
    if (method === 'getblockreward') return {poi_atoms: '2250000000', verifier_atoms: '250000000', subsidy_atoms: '2500000000'};
    throw new Error(`unexpected RPC ${method}`);
  },
};
const recorded = [];
const db = {
  recordPoiBlock(row) {
    recorded.push({
      ...row,
      coin_id: row.coinId,
      coin_symbol: row.coinSymbol,
    });
    return {ok: true, inserted: true};
  },
};

(async () => {
  const sync = createPoiBlockSync({cfg: {network: {rpc_url: 'http://127.0.0.1:1'}}, rpc, db});
  const result = await sync.syncFinalizedBlocks(coin);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.chain_height, 4);
  assert.strictEqual(result.finalized_height, 3);
  assert.strictEqual(result.scanned, 3, 'unfinalized tip height must not be scanned');
  assert.strictEqual(result.authorized, 2, 'blocks without a pool binding must not be recorded');
  assert.strictEqual(result.recorded, 2);
  assert.strictEqual(recorded.length, 2);

  for (const row of recorded) {
    assert.strictEqual(row.coin_id, 7);
    assert.strictEqual(row.coin_symbol, 'PHX');
    assert.strictEqual(row.reward, 25, 'reward must be contributor + verifier atoms, not subsidy added again');
    assert.strictEqual(row.status, 'accepted');
    assert.strictEqual(row.finality_status, 'finalized');
    assert.strictEqual(row.bft_role, 'finalization_only');
    assert.ok(row.worker.startsWith('worker-'));
    assert.ok(row.address.startsWith('address-'));
  }
  assert.deepStrictEqual(recorded.map((r) => r.height), [1, 3]);
  assert.ok(calls.some((c) => c.method === 'getpoiblockbinding' && c.params.block_hash === hashes[1]));

  const noCoin = await sync.syncFinalizedBlocks(null);
  assert.strictEqual(noCoin.ok, false);

  console.log('PASS PoI finalized block backfill uses real binding, reward, and finality');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
