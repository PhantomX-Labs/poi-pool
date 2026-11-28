'use strict';

const assert = require('assert');
const {bitsToDifficulty, confirmationsAtHeight, rewardFromVerboseBlock} = require('../lib/block');

assert.strictEqual(bitsToDifficulty('1d00ffff'), 1, 'mainnet minimum difficulty compact');
assert.ok(Math.abs(bitsToDifficulty('207fffff') - 4.656542373906925e-10) < 1e-20,
  'regtest compact difficulty matches PhantomX getdifficulty');
assert.strictEqual(bitsToDifficulty('00000000'), null, 'invalid compact is reported as N/A');
assert.strictEqual(rewardFromVerboseBlock({tx: [{vout: [{value: 50}, {value: 2.5}]}]}), 52.5,
  'block reward is the sum of coinbase outputs');
assert.strictEqual(rewardFromVerboseBlock({tx: []}), null, 'missing block data is reported as N/A');
assert.strictEqual(confirmationsAtHeight(1500, 1504), 5, 'confirmations grow with the live tip');
assert.strictEqual(confirmationsAtHeight(1505, 1504), 0, 'future or orphaned blocks have no confirmations');
console.log('PASS network difficulty, block reward, and live confirmations derived from node data');
