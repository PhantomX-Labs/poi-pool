'use strict';

const assert = require('assert');
const fs = require('fs');

// Keep the real payout state file untouched: this test exercises runCycle
// against an in-memory stand-in for data/payout_state.json.
const realReadFileSync = fs.readFileSync;
const realWriteFileSync = fs.writeFileSync;
const realRenameSync = fs.renameSync;
let storedState = null;
fs.readFileSync = function readFileSync(path, ...args) {
  if (String(path).endsWith('payout_state.json')) {
    if (storedState == null) {
      const e = new Error('no payout state');
      e.code = 'ENOENT';
      throw e;
    }
    return storedState;
  }
  return realReadFileSync.call(fs, path, ...args);
};
fs.writeFileSync = function writeFileSync(path, data, ...args) {
  if (String(path).endsWith('payout_state.json.tmp')) {
    storedState = String(data);
    return;
  }
  return realWriteFileSync.call(fs, path, data, ...args);
};
fs.renameSync = function renameSync(from, to) {
  if (String(from).endsWith('payout_state.json.tmp') && String(to).endsWith('payout_state.json')) return;
  return realRenameSync.call(fs, from, to);
};

const payout = require('../lib/payout');
const {
  computePendingPoi, walletAccounting, configuredInterval, configuredConfirmationTarget,
  feeTierFor, confirmationFeeTiers, scheduleFor, sendManyPayments, runCycle,
  isPayableAddress,
} = payout;

const poolAddress = 'tphx1q04ypn7j078lgywznshcrm8znucsvlfp5g0krp83pghdlvnv74zws5jjexq';
const rewardAddress = 'tphx1q4l0ute3esfw7gj5qj8x6t0ukgdvfxxvq2v3z457j4rnqmpdqn8tqr5afnf';
assert.strictEqual(isPayableAddress(rewardAddress), true,
  'a real bech32 reward address must be accepted');
assert.strictEqual(isPayableAddress('verified-poi-owner'), false,
  'a placeholder reward label must never be sent to sendmany');
assert.strictEqual(isPayableAddress('addr1'), false);

const coin = {id: 1, symbol: 'PHX', enabled: true, daemon_config: {rpc_protocol: 'phantomx'}};
const cfg = {
  network: {protocol: 'phantomx', rpc_url: 'http://127.0.0.1:18740'},
  rewards: {pool_fee: 0, minimum_payout: 0.01, pool_poi_address: poolAddress},
};

const db = {
  getBlocks(limit, coinId) {
    assert.strictEqual(coinId, 1);
    return [
      // Genesis has no spendable contributor UTXO and must not be promised.
      {height: 1, reward: 25, status: 'accepted', finality_status: 'finalized', bft_role: 'finalization_only'},
      // Matured, finalized, pool-authorized: the only distributable block.
      {height: 101, reward: 25, status: 'accepted', finality_status: 'finalized', bft_role: 'finalization_only'},
      // Not matured.
      {height: 150, reward: 25, status: 'accepted', finality_status: 'finalized', bft_role: 'finalization_only'},
      // No verifier/BFT finality.
      {height: 90, reward: 25, status: 'accepted'},
      // Unrelated PoW-style row with an inflated reward.
      {height: 80, reward: 999, status: 'accepted'},
    ];
  },
  getPoiPoolStats() {
    return {totals: {units: 200}};
  },
  listPoiWorkers() {
    return {workers: [
      {worker_id: `${poolAddress}.qt-wallet`, address: poolAddress, units: 50},
      {worker_id: `${rewardAddress}.qt-wallet`, address: rewardAddress, units: 150},
    ]};
  },
  queryPayments() {
    return {payments: []};
  },
};

const rpc = {
  async callRpcAsync(rpcCfg, method) {
    if (method === 'getblockcount') return {count: 200};
    if (method === 'verifier_list') {
      return {verifiers_json: JSON.stringify([
        {id: 'v1', address: 'tphx1verifierone', status: 'ACTIVE'},
        {id: 'v2', address: 'tphx1verifiertwo', status: 'ACTIVE'},
      ])};
    }
    throw new Error(`unexpected RPC ${method}`);
  },
};

(async () => {
  const calc = await computePendingPoi(cfg, db, rpc, coin);
  assert.strictEqual(calc.mode, 'poi');
  assert.strictEqual(calc.counted_blocks, 1,
    'only matured finalized non-genesis pool blocks may fund payouts');
  assert.strictEqual(calc.total_reward, 25);
  assert.strictEqual(calc.distributable_poi, 22.5,
    'the pool batch may spend only the 90% contributor share held in its wallet');
  assert.strictEqual(calc.verifier_on_chain, 2.5,
    'the 10% verifier share is already paid by the chain coinbase');
  assert.strictEqual(Object.keys(calc.pending).length, 1);
  const contributor = calc.pending[rewardAddress];
  assert.ok(contributor, 'payout must be keyed by the registered reward address');
  assert.strictEqual(contributor.due, 16.875);
  assert.ok(!calc.pending[poolAddress], 'the pool must never send a PoI payout to its own wallet');
  assert.ok(!calc.pending[`${rewardAddress}.qt-wallet`], 'a worker id must never be used as a payout address');
  assert.deepStrictEqual(calc.verifier_fees, [],
    'verifier addresses must never be paid twice from the pool wallet');

  assert.strictEqual(payout.DEFAULT_INTERVAL_MS, 10 * 60 * 1000);
  assert.strictEqual(configuredInterval({payouts: {interval_ms: 600000}}), 600000);
  assert.strictEqual(configuredInterval({payouts: {interval_ms: 'invalid'}}), payout.DEFAULT_INTERVAL_MS);
  const noSchedule = scheduleFor({}, cfg);
  assert.strictEqual(noSchedule.status, 'not_available');
  assert.strictEqual(noSchedule.next_payment_at, null);
  const scheduled = scheduleFor({last_run: '2026-01-01T00:00:00.000Z'}, cfg);
  assert.strictEqual(scheduled.status, 'scheduled');
  assert.strictEqual(scheduled.interval_minutes, 10);
  assert.strictEqual(scheduled.next_payment_at, '2026-01-01T00:10:00.000Z');

  // Confirmation targets choose the batch fee only. Maturity remains 100.
  assert.strictEqual(configuredConfirmationTarget(cfg), 6);
  assert.deepStrictEqual(feeTierFor(cfg), {
    confirmation_target: 6, fee: 0.001, fee_atoms: '100000',
    fee_is_per_batch: true, maturity_confirmations: 100,
  });
  assert.strictEqual(configuredConfirmationTarget({payouts: {confirmation_target: 2}}), 2);
  assert.strictEqual(feeTierFor({payouts: {confirmation_target: 2}}).fee_atoms, '10000000');
  assert.strictEqual(feeTierFor({payouts: {confirmation_target: 4}}).fee, 0.01);
  assert.strictEqual(feeTierFor({payouts: {confirmation_target: '6'}}).fee, 0.001);
  const runtimeFeeCfg = {...cfg, _runtime: {getSettings: () => ({payout_confirmation_target: 4})}};
  assert.strictEqual(configuredConfirmationTarget(runtimeFeeCfg), 4,
    'admin setting must override the file default');
  assert.strictEqual(configuredConfirmationTarget({payouts: {confirmation_target: 99}}), 6,
    'an unsupported confirmation target must fail closed to the cheapest default');
  assert.deepStrictEqual(confirmationFeeTiers(), [
    {confirmation_target: 2, fee: 0.1, fee_atoms: '10000000'},
    {confirmation_target: 4, fee: 0.01, fee_atoms: '1000000'},
    {confirmation_target: 6, fee: 0.001, fee_atoms: '100000'},
  ]);
  assert.strictEqual(scheduled.fee_tier.fee_atoms, '100000');

  const calls = [];
  const batchRpc = {
    async callRpcAsync(rpcCfg, method, params) {
      calls.push({rpcCfg, method, params});
      return {txid: 'batch-txid'};
    },
  };
  const batch = await sendManyPayments(batchRpc, cfg, coin, [
    {address: 'addr1', amount: 1.5},
    {address: 'addr1', amount: 0.5},
    {address: 'addr2', amount: 2},
  ]);
  assert.strictEqual(batch.status, 'sent');
  assert.strictEqual(batch.batch, true);
  assert.strictEqual(batch.address_count, 2, 'duplicate addresses count as one batch recipient');
  assert.strictEqual(batch.txid, 'batch-txid');
  assert.strictEqual(calls.length, 1, 'all addresses must be paid by one sendmany call');
  assert.strictEqual(calls[0].method, 'sendmany');
  assert.deepStrictEqual(JSON.parse(calls[0].params.amounts_json), {addr1: '2', addr2: '2'});
  assert.strictEqual(calls[0].params.fee, '0.001', 'default payout fee must be 0.001 PHX per batch');
  assert.strictEqual(batch.fee_tier.confirmation_target, 6);
  assert.strictEqual(batch.fee_tier.maturity_confirmations, 100);
  const failed = await sendManyPayments({
    async callRpcAsync() { throw new Error('rpc unavailable'); },
  }, cfg, coin, [{address: 'addr1', amount: 1}]);
  assert.strictEqual(failed.status, 'failed', 'a rejected sendmany is a failed attempt, still owed but not paid');
  assert.ok(String(failed.error).includes('rpc unavailable'));
  assert.strictEqual(failed.txid, undefined);

  // Wallet accounting reads real records: paid needs a txid, and immature is
  // the contribution share of finalized blocks below 100 confirmations.
  const acctDb = {
    queryPayments() {
      return {payments: [
        {address: rewardAddress, amount: 2, status: 'sent', ts: Date.parse('2026-01-01T00:05:00.000Z')},
        {address: rewardAddress, amount: 1, status: 'pending', ts: Date.parse('2026-01-01T00:06:00.000Z')},
      ]};
    },
    getBlocks() {
      return [
        {height: 150, reward: 10, status: 'accepted', finality_status: 'finalized', bft_role: 'finalization_only', address: rewardAddress, ts: Date.parse('2026-01-01T00:04:00.000Z')},
        {height: 190, reward: 10, status: 'accepted', address: rewardAddress, ts: Date.parse('2026-01-01T00:07:00.000Z')},
        {height: 140, reward: 10, status: 'accepted', finality_status: 'finalized', bft_role: 'finalization_only', address: 'other', ts: Date.parse('2026-01-01T00:03:00.000Z')},
        {height: 95, reward: 10, status: 'accepted', finality_status: 'finalized', bft_role: 'finalization_only', address: rewardAddress, ts: Date.parse('2026-01-01T00:02:00.000Z')},
      ];
    },
    getPoiPoolStats() { return {totals: {units: 200}}; },
    listPoiWorkers() { return {workers: [{address: rewardAddress, units: 50}, {address: 'other', units: 150}]}; },
  };
  const acct = walletAccounting(cfg, acctDb, coin, rewardAddress, 200);
  assert.strictEqual(acct.paid_balance, 2, 'a pending row without a txid is not paid');
  assert.strictEqual(acct.paid_availability, 'available');
  assert.strictEqual(acct.immature_balance, 2.25, 'immature is 90% of one 10-coin block times the 25% contribution share');
  assert.strictEqual(acct.immature_availability, 'available');
  assert.ok(acct.immature_note.includes('1 block below 100 confirmations'));

  // A successful cycle must clear the paid address from pending_balances, and
  // the recorded payment must prevent a second cycle from paying it again.
  const recorded = [];
  let sendCalls = 0;
  const cycleDb = {
    getBlocks: db.getBlocks,
    getPoiPoolStats: db.getPoiPoolStats,
    listPoiWorkers: db.listPoiWorkers,
    queryPayments() { return {payments: recorded}; },
  };
  const cycleRpc = {
    async callRpcAsync(rpcCfg, method, params) {
      if (method === 'getblockcount') return {count: 200};
      if (method === 'verifier_list') return {verifiers_json: '[]'};
      if (method === 'sendmany') {
        assert.deepStrictEqual(JSON.parse(params.amounts_json), {[rewardAddress]: '16.875'});
        assert.strictEqual(params.fee, '0.001');
        sendCalls++;
        recorded.push({address: rewardAddress, amount: 22.5, status: 'sent', txid: 'cycle-txid'});
        return {txid: 'cycle-txid'};
      }
      throw new Error(`unexpected RPC ${method}`);
    },
  };
  const runtimeCfg = {...cfg, _runtime: {getCoins: () => [coin], getActiveCoin: () => coin}};
  storedState = null;
  const firstCycle = await runCycle(runtimeCfg, cycleDb, cycleRpc);
  assert.strictEqual(firstCycle.ok, true);
  assert.strictEqual(sendCalls, 1);
  const stateAfterFirst = payout.loadState();
  assert.strictEqual(stateAfterFirst.pending_balances[1].addresses[rewardAddress], undefined,
    'a successfully paid address must not remain in pending_balances');
  assert.strictEqual(stateAfterFirst.interval_ms, 600000);
  assert.strictEqual(stateAfterFirst.next_payment_at, scheduleFor(stateAfterFirst, cfg).next_payment_at);
  assert.strictEqual(firstCycle.fee_tier.fee_atoms, '100000');
  assert.deepStrictEqual(stateAfterFirst.fee_tier, firstCycle.fee_tier);

  const secondCycle = await runCycle(runtimeCfg, cycleDb, cycleRpc);
  assert.strictEqual(secondCycle.ok, true);
  assert.strictEqual(sendCalls, 1, 'a recorded successful payment must not be paid twice');

  // A malformed reward address stays pending and never poisons another
  // contributor's sendmany batch.
  const invalidAddress = 'verified-poi-owner';
  const invalidRecorded = [];
  const guardedDb = {
    getBlocks: db.getBlocks,
    getPoiPoolStats: db.getPoiPoolStats,
    listPoiWorkers() {
      return {workers: [
        {address: rewardAddress, units: 150},
        {address: invalidAddress, units: 50},
      ]};
    },
    queryPayments() { return {payments: invalidRecorded}; },
    recordPayment(row) { invalidRecorded.push(row); },
  };
  let guardedSendCalls = 0;
  const guardedRpc = {
    async callRpcAsync(rpcCfg, method, params) {
      if (method === 'getblockcount') return {count: 200};
      if (method === 'verifier_list') return {verifiers_json: '[]'};
      if (method === 'sendmany') {
        const amounts = JSON.parse(params.amounts_json);
        assert.deepStrictEqual(amounts, {[rewardAddress]: '16.875'});
        assert.strictEqual(amounts[invalidAddress], undefined,
          'an invalid reward address must not be included in the batch');
        guardedSendCalls++;
        return {txid: 'guarded-txid'};
      }
      throw new Error(`unexpected RPC ${method}`);
    },
  };
  storedState = null;
  const guarded = await runCycle(runtimeCfg, guardedDb, guardedRpc);
  assert.strictEqual(guardedSendCalls, 1, 'valid contributors must still be paid');
  assert.strictEqual(guarded.payments.some((p) => p.address === invalidAddress && p.status === 'failed'), true,
    'the invalid address must remain visible in audit results');
  assert.strictEqual(invalidRecorded.some((p) => p.address === invalidAddress), false,
    'no payment row is created when no sendmany was attempted');
  assert.strictEqual(payout.loadState().pending_balances[1].addresses[invalidAddress], 5.625,
    'the rejected amount remains pending, not silently paid');

  const {RuntimeManager} = require('../lib/admin/runtime');
  const validator = Object.create(RuntimeManager.prototype);
  assert.deepStrictEqual(validator.validateSettingsPatch({payout_confirmation_target: 2}), []);
  assert.ok(validator.validateSettingsPatch({payout_confirmation_target: 5}).length,
    'admin settings must reject unsupported fee targets');

  fs.readFileSync = realReadFileSync;
  fs.writeFileSync = realWriteFileSync;
  fs.renameSync = realRenameSync;
  console.log('PASS PoI payout uses matured blocks, 10-minute batches, and real pending balances');
})().catch((e) => {
  fs.readFileSync = realReadFileSync;
  fs.writeFileSync = realWriteFileSync;
  fs.renameSync = realRenameSync;
  console.error(e);
  process.exit(1);
});
