'use strict';

/**
 * Regression tests for phantomx Stratum compatibility.
 *
 * The expected targets below were produced by compiling and running the
 * miner's own diff_to_target() (phantomx/util.c) with the difficulty that
 * phantomx actually uses in cpu-miner.c:stratum_gen_work():
 *
 *     diff_to_target(stratum_difficulty / 65536.0)
 *
 * where stratum_difficulty is what the pool sends in mining.set_difficulty
 * (miner.diff / 65536, floored at 1/16384). The pool's shareLimit() must
 * produce the identical 256-bit target, otherwise every valid miner share
 * would be rejected as "Low difficulty share".
 */

const assert = require('assert');
const {shareLimit, stratumDifficulty} = require('../lib/stratum');
const {swapWords, notifyParams, buildHeader, buildCoinbase, sha256d} = require('../lib/block');

const cases = [
  {diff: 1,       stratum: 0.00006103515625, target: '3fffc00000000000000000000000000000000000000000000000000000000000'},
  {diff: 16,      stratum: 0.000244140625,    target: '0ffff00000000000000000000000000000000000000000000000000000000000'},
  {diff: 256,     stratum: 0.00390625,        target: '00ffff0000000000000000000000000000000000000000000000000000000000'},
  {diff: 1024,    stratum: 0.015625,          target: '003fffc000000000000000000000000000000000000000000000000000000000'},
  {diff: 1000000, stratum: 15.2587890625,     target: '000010c6e6d9be4c000000000000000000000000000000000000000000000000'},
];

let failed = 0;
for (const c of cases) {
  const sd = stratumDifficulty(c.diff);
  const target = shareLimit(c.diff).toString(16).padStart(64, '0');
  const okSd = Math.abs(sd - c.stratum) < 1e-12;
  const okTarget = target === c.target;
  console.log(`${okSd && okTarget ? 'PASS' : 'FAIL'} diff=${c.diff} stratum=${sd} target=${target}`);
  if (!okSd || !okTarget) failed++;
}

console.log(`\nResult: passed=${cases.length - failed} failed=${failed}`);

// phantomx decodes every 4-byte group of mining.notify with le32dec() and
// (after the PHR hash fix) serializes those words big-endian when hashing.
// notifyParams() must therefore word-reverse prevInternal with a full 32-bit
// swap. A 16-bit-only swap silently changes every submitted header and makes
// almost all shares fail with "Low difficulty share".
function check(name, fn) {
  try { fn(); console.log(`PASS ${name}`); }
  catch (e) { console.log(`FAIL ${name}: ${e.message}`); failed++; }
}

function le32dec(buf, off) {
  return buf.readUInt32LE(off);
}
function wordsToBeHex(words) {
  return Buffer.from(words.map(w => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(w >>> 0, 0);
    return b.toString('hex');
  }).join(''), 'hex').toString('hex');
}

const prevInternal = Buffer.from('7c7bb46c83ce02471689869264042675e64fa2e5856668a44f9a0c2d7f8a0102', 'hex');
const merkleInternal = Buffer.from('b916464c25b430898894dbc9bc4d7b81c552e4a51f3cb2b7bccc35752122cd65a', 'hex');
const coinb1 = Buffer.from('01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff0b012108', 'hex');
const coinb2 = Buffer.from('ffffffff0100743ba40b0000001976a91427432b7eb1e9076260ef79dafe3995fff960ae2188ac00000000', 'hex');
const job = {
  prevInternal,
  coinb1,
  coinb2,
  branches: [],
  versionHex: '20000000',
  bitsHex: '207fffff',
  time: 0x6b01356d,
  version: 0x20000000,
  bits: 0x207fffff,
};

check('swapWords reverses each 32-bit word', () => {
  assert.strictEqual(swapWords(Buffer.from('0102030405060708', 'hex')).toString('hex'), '0403020108070605');
  assert.strictEqual(swapWords(swapWords(prevInternal)).toString('hex'), prevInternal.toString('hex'));
});

check('notify prev round-trips to the pool header prev', () => {
  const params = notifyParams(job, '1.1', false);
  const sentPrev = Buffer.from(params[1], 'hex');
  assert.strictEqual(sentPrev.toString('hex'), swapWords(prevInternal).toString('hex'));

  // What phantomx ends up hashing for the prev field.
  const minerWords = [];
  for (let i = 0; i < 8; i++) minerWords.push(le32dec(sentPrev, i * 4));
  assert.strictEqual(wordsToBeHex(minerWords), prevInternal.toString('hex'));
});

check('simulated miner header matches buildHeader()', () => {
  const params = notifyParams(job, '1.1', false);
  const sentPrev = Buffer.from(params[1], 'hex');
  const cb = Buffer.concat([coinb1, Buffer.from('ca5a69bd', 'hex'), Buffer.from('00000000', 'hex'), coinb2]);
  const merkle = sha256d(cb);

  const words = [le32dec(Buffer.from(params[5], 'hex'), 0)];
  for (let i = 0; i < 8; i++) words.push(le32dec(sentPrev, i * 4));
  for (let i = 0; i < 8; i++) words.push(merkle.readUInt32BE(i * 4));
  const nonceHex = 'a4060000'; // as submitted by phantomx (le32enc of its counter)
  words.push(le32dec(Buffer.from(params[7], 'hex'), 0));
  words.push(le32dec(Buffer.from(params[6], 'hex'), 0));
  words.push(le32dec(Buffer.from(nonceHex, 'hex'), 0));
  const minerHeader = Buffer.from(wordsToBeHex(words), 'hex');

  const poolHeader = buildHeader({
    version: parseInt(params[5], 16) >>> 0,
    prevHashInternal: prevInternal,
    merkleRootInternal: merkle,
    ntime: parseInt(params[7], 16) >>> 0,
    bits: parseInt(params[6], 16) >>> 0,
    nonce: parseInt(nonceHex, 16) >>> 0,
  });
  assert.strictEqual(minerHeader.toString('hex'), poolHeader.toString('hex'));
  assert.strictEqual(minerHeader.length, 80);
});

check('DIP0003 coinbase is a CbTx special transaction', () => {
  const payload = '0300b00100000000000000000000000000000000000000000000000000000000000000000000';
  const tpl = {
    height: 432,
    coinbasevalue: 431122450,
    coinbase_payload: payload,
  };
  const {coinb1, coinb2} = buildCoinbase(tpl, '76a91427432b7eb1e9076260ef79dafe3995fff960ae2188ac', 8, '');
  // PackVersionAndType(3, TRANSACTION_COINBASE=5) = 0x00050003
  assert.strictEqual(coinb1.subarray(0, 4).toString('hex'), '03000500');
  const p = Buffer.from(payload, 'hex');
  assert.strictEqual(coinb2.subarray(-(p.length + 1)).toString('hex'),
    Buffer.concat([Buffer.from([p.length]), p]).toString('hex'));
});

check('legacy coinbase stays version 1 without CbTx payload', () => {
  const tpl = {height: 431, coinbasevalue: 431122450};
  const {coinb1, coinb2} = buildCoinbase(tpl, '76a91427432b7eb1e9076260ef79dafe3995fff960ae2188ac', 8, 'tag');
  assert.strictEqual(coinb1.subarray(0, 4).toString('hex'), '01000000');
  assert.strictEqual(coinb2.subarray(-4).toString('hex'), '00000000'); // nLockTime, no payload
});

check('coinbase includes mandatory masternode payout (bad-cb-payee)', () => {
  const tpl = {
    height: 500,
    coinbasevalue: 400327990,
    masternode: [{payee: '', script: '6a', amount: 112592247}],
  };
  const {poolValue, outputs} = buildCoinbase(tpl, '76a91427432b7eb1e9076260ef79dafe3995fff960ae2188ac', 8, '');
  assert.strictEqual(poolValue, 400327990 - 112592247);
  assert.strictEqual(outputs.length, 2);
  assert.strictEqual(outputs[1].script.toString('hex'), '6a');
  assert.strictEqual(outputs[1].amount, 112592247n);
});

console.log(`\nFinal Result: failed=${failed}`);
process.exit(failed ? 1 : 0);
