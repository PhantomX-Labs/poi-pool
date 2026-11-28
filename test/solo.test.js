'use strict';

/**
 * Regression tests for pool-side solo mining.
 *
 * A solo login must produce a private job whose coinbase output pays the
 * miner's own scriptPubKey (not the pool's), with no pool tag and the full
 * spendable coinbase value.
 */

const assert = require('assert');
const block = require('../lib/block');
const {StratumServer} = require('../lib/stratum');

const POOL_SCRIPT = '76a914' + '22'.repeat(20) + '88ac';
const MINER_SCRIPT = '76a914' + '33'.repeat(20) + '88ac';
const NODE_SCRIPT = '76a914' + '11'.repeat(20) + '88ac';

const template = {
  height: 12345,
  coinbasevalue: 5000000000,
  bits: '1d00ffff',
  previousblockhash: '00'.repeat(32),
  curtime: 1700000000,
  version: 1,
  transactions: [],
  smartnode: [{script: NODE_SCRIPT, amount: 100}],
};

let failed = 0;
function check(name, fn) {
  try { fn(); console.log('PASS ' + name); }
  catch (e) { console.log('FAIL ' + name + ': ' + e.message); failed++; }
}

check('solo coinbase pays the miner script, not the pool script', () => {
  const solo = block.buildJob(template, MINER_SCRIPT, 8, '');
  const coinb2 = solo.coinb2.toString('hex');
  assert.ok(coinb2.includes(MINER_SCRIPT), 'miner script missing from coinbase');
  assert.ok(!coinb2.includes(POOL_SCRIPT), 'pool script leaked into solo coinbase');
});

check('prop coinbase still pays the pool script', () => {
  const prop = block.buildJob(template, POOL_SCRIPT, 8, '/PhantomXPool/');
  const coinb2 = prop.coinb2.toString('hex');
  assert.ok(coinb2.includes(POOL_SCRIPT), 'pool script missing from prop coinbase');
  assert.ok(!coinb2.includes(MINER_SCRIPT), 'miner script leaked into prop coinbase');
});

check('solo coinbase keeps required node outputs and full remaining value', () => {
  const solo = block.buildJob(template, MINER_SCRIPT, 8, '');
  assert.strictEqual(solo.poolValue, template.coinbasevalue - 100);
  assert.ok(solo.coinb2.toString('hex').includes(NODE_SCRIPT), 'smartnode output missing');
});

check('solo job has no coinbase tag', () => {
  const solo = block.buildJob(template, MINER_SCRIPT, 8, '');
  assert.ok(!solo.coinb2.toString('hex').includes(Buffer.from('/PhantomXPool/').toString('hex')));
});

check('buildSoloJob marks job as solo and assigns an id', () => {
  const ctx = {jobSeq: 0};
  const job = StratumServer.prototype.buildSoloJob.call(ctx, template, MINER_SCRIPT);
  assert.strictEqual(job.solo, true);
  assert.strictEqual(job.id, '1');
  assert.strictEqual(ctx.jobSeq, 1);
});

check('coinbaseFor builds a tx containing the miner output', () => {
  const solo = block.buildJob(template, MINER_SCRIPT, 8, '');
  const {tx} = block.coinbaseFor(solo, Buffer.alloc(8));
  assert.ok(tx.toString('hex').includes(MINER_SCRIPT));
});

console.log('\nResult: ' + (6 - failed) + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
