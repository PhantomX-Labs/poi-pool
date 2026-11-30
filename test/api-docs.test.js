'use strict';

// The live /api/docs contract must stay complete: every HTTP surface exposed
// by the pool must be discoverable from the running service.
const assert = require('assert');
const docs = require('../lib/api-docs');

const expected = [
  '/api/docs',
  '/api/explorer',
  '/api/events',
  '/api/status',
  '/api/overview',
  '/api/miners',
  '/api/workers',
  '/api/blocks',
  '/api/payments',
  '/api/coins',
  '/api/config',
  '/api/logs',
  '/api/pool/{symbol}',
  '/api/pool/{symbol}/miners',
  '/api/pool/{symbol}/workers',
  '/api/pool/{symbol}/blocks',
  '/api/pool/{symbol}/payments',
  '/api/pool/{symbol}/leaderboard',
  '/api/pool/{symbol}/hashrate',
  '/api/pool/{symbol}/wallet/{address}',
  '/api/pool/{symbol}/wallet/{address}/hashrate',
  '/api/pool/{symbol}/events',
  '/api/poi/info',
  '/api/poi/stats',
  '/api/poi/workers',
  '/api/poi/worker',
  '/api/poi/series',
  '/api/poi/size',
  '/api/poi/capacity',
  '/api/poi/register',
  '/api/poi/submit',
  '/api/poi/offline',
  '/api/speedtest/config',
  '/api/speedtest/session',
  '/api/speedtest/garbage',
  '/api/speedtest/empty',
  '/api/speedtest/ping',
  '/api/speedtest/finish',
  '/api/payout/status',
  '/api/realtime/status',
  '/api/admin/login',
  '/api/admin/logout',
  '/api/admin/session',
  '/api/admin/dashboard',
  '/api/admin/coins',
  '/api/admin/rpc/test',
  '/api/admin/fees',
  '/api/admin/settings',
  '/api/admin/logs',
  '/api/admin/logs/clear',
  '/api/admin/users',
  '/api/admin/monitoring',
  '/api/admin/payments',
  '/api/admin/miners',
  '/api/admin/workers',
];

assert.strictEqual(docs.openapi, '3.0.3');
assert.ok(docs.paths['/api/explorer'].get.description.includes('live contract'));
assert.ok(docs.paths['/api/docs'].get.description.includes('?format=json'));
for (const path of expected) {
  assert.ok(docs.paths[path], `API documentation must expose ${path}`);
  assert.ok(Object.keys(docs.paths[path]).some((m) => ['get', 'post', 'put', 'delete'].includes(m)),
    `${path} must declare at least one HTTP method`);
}
assert.strictEqual(docs.paths['/api/speedtest/empty'].get && docs.paths['/api/speedtest/empty'].post ? true : false, true);
assert.strictEqual(docs.paths['/api/speedtest/ping'].get && docs.paths['/api/speedtest/ping'].post ? true : false, true);
assert.strictEqual(docs['x_phantomx'].poi.reward_split.poi_contributors_percent, 90);
assert.strictEqual(docs['x_phantomx'].poi.reward_split.verifiers_percent, 10);
assert.strictEqual(docs['x_phantomx'].poi.reward_split.pool_subsidy, false);
assert.strictEqual(docs['x_phantomx'].poi.declared_capacity_authoritative, false);
assert.strictEqual(docs['x_phantomx'].poi.verified_throughput_authoritative, true);
assert.strictEqual(docs['x_phantomx'].poi.measured_values_pool_observed_only, true);
assert.strictEqual(docs['x_phantomx'].speedtest.client_supplied_values_accepted, false);
assert.ok(docs['x_phantomx'].poi.qt_only_ui_rows.includes('PoI Threshold'));
assert.ok(docs['x_phantomx'].poi.qt_only_ui_rows.includes('Capacity Check'));
assert.ok(docs.paths['/api/status'].get.description.includes('Measured fields are pool-verified'));
assert.ok(docs.paths['/api/status'].get.description.includes('90s/100s = 90%'));
assert.ok(docs.paths['/api/status'].get.description.includes('110s/100s = 110%'));
assert.ok(docs.paths['/api/blocks'].get.description.includes('height DESC then ts DESC'));
assert.ok(docs.paths['/api/blocks'].get.description.includes('never concatenated'));
assert.ok(docs.paths['/api/coins'].get.description.includes('no separate public coin page'));
assert.equal(docs['x_phantomx'].payout.interval_minutes, 10);
assert.equal(docs['x_phantomx'].payout.batch_rpc, 'sendmany');
assert.equal(docs['x_phantomx'].payout.one_transaction_per_cycle, true);
assert.equal(docs['x_phantomx'].payout.contributor_share_percent, 90);
assert.equal(docs['x_phantomx'].payout.verifier_share_percent, 10);
assert.equal(docs['x_phantomx'].payout.verifier_share_paid_by_coinbase, true);
assert.equal(docs['x_phantomx'].payout.fee_is_per_batch, true);
assert.deepStrictEqual(docs['x_phantomx'].payout.confirmation_fee_tiers, {
  '2': {fee: 0.1, fee_atoms: '10000000'},
  '4': {fee: 0.01, fee_atoms: '1000000'},
  '6': {fee: 0.001, fee_atoms: '100000'},
});
assert.equal(docs['x_phantomx'].payout.default_confirmation_target, 6);
assert.equal(docs['x_phantomx'].payout.maturity_confirmations, 100);
assert.ok(docs.paths['/api/payout/status'].get.description.includes('0.1'));
assert.ok(docs.paths['/api/payout/status'].get.description.includes('0.01'));
assert.ok(docs.paths['/api/payout/status'].get.description.includes('0.001'));
assert.equal(docs['x_phantomx'].ui.separate_coin_pages, false);
assert.equal(docs['x_phantomx'].ui.separate_wallet_pages, false);
assert.equal(docs['x_phantomx'].ui.block_order, 'height DESC, ts DESC');

console.log('PASS API documentation contract covers every pool endpoint');
