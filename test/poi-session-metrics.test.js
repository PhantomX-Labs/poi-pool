'use strict';

// Focused regression test for the PhantomX session-token contract and the
// rolling-window PoI rate helper used by the public status APIs.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../lib/db');
const {defaults} = require('../lib/config');
const {deriveSessionToken} = require('../lib/dashboard');

const secret = 'local-dev-session-secret';
const workerId = 'poi-worker-1';
const epoch = 7;
const evidence = 'b'.repeat(64);
const expected = crypto.createHash('sha256')
  .update(`${secret}|${workerId}|${epoch}|${evidence}`, 'utf8')
  .digest('hex');

assert.strictEqual(defaults.verification.session_shared_secret, secret, 'default shared secret matches the node contract');
assert.strictEqual(defaults.verification.enabled, true, 'verification is enabled by default');
assert.strictEqual(defaults.verification.require_active_pool_session, true, 'active pool session is required by default');
assert.strictEqual(defaults.verification.min_quorum, 1, 'default quorum is one');
assert.strictEqual(defaults.metrics.poi_rate_window_seconds, 300, 'default PoI rate window is 300 seconds');
assert.strictEqual(defaults.metrics.share_rate_window_seconds, 300, 'default share rate window is 300 seconds');
assert.strictEqual(defaults.metrics.target_block_interval_seconds, 60, 'default target block interval is 60 seconds');
assert.strictEqual(defaults.metrics.cumulative_units_as_speed, false, 'cumulative units must not be used as speed');

assert.strictEqual(deriveSessionToken(secret, workerId, epoch, evidence), expected, 'token uses the exact pipe-delimited SHA256 preimage');
assert.match(expected, /^[0-9a-f]{64}$/, 'token is full lowercase hex');
assert.notStrictEqual(deriveSessionToken(secret, workerId, epoch + 1, evidence), expected, 'epoch changes the token');
assert.notStrictEqual(deriveSessionToken('other-secret', workerId, epoch, evidence), expected, 'secret changes the token');
assert.notStrictEqual(deriveSessionToken(secret, workerId, epoch, 'c'.repeat(64)), expected, 'evidence changes the token');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miningpool-poi-metrics-'));
try {
  db.init({database: {type: 'sqlite', path: path.join(dir, 'poi.db')}});
  assert.strictEqual(db.driver, 'sqlite', 'SQLite driver must be available for this regression test');

  db.registerPoiWorker({workerId, operatorId: 'operator-1', role: 'poi_worker', authToken: 'auth-1', coinId: 1});
  const submitted = db.submitPoiShare({
    workerId, role: 'poi_worker', epoch, units: 10,
    evidenceHashHex: evidence, coinId: 1, authToken: 'auth-1',
  });
  assert.strictEqual(
    deriveSessionToken(secret, submitted.worker_id, submitted.epoch, submitted.evidence_hash_hex),
    expected,
    'token derived from the authoritative submit response matches the node-side formula',
  );

  const raw = db._raw();
  raw.prepare('DELETE FROM poi_shares').run();
  const insert = raw.prepare(`INSERT INTO poi_shares(ts,coin_id,worker_id,role,epoch,units,evidence_hash_hex,accepted)
    VALUES (?,?,?,?,?,?,?,?)`);
  const base = Date.now();
  insert.run(base - 60 * 1000, 1, 'w1', 'poi_worker', 1, 300, 'a'.repeat(64), 1);
  insert.run(base - 290 * 1000, 1, 'w1', 'poi_worker', 2, 100, 'b'.repeat(64), 1);
  insert.run(base - 1000 * 1000, 1, 'w1', 'poi_worker', 3, 500, 'c'.repeat(64), 1);
  insert.run(base - 120 * 1000, 1, 'w2', 'poi_worker', 1, 200, 'd'.repeat(64), 1);
  insert.run(base - 900 * 1000, 1, 'w2', 'poi_worker', 2, 50, 'e'.repeat(64), 1);
  insert.run(base - 30 * 1000, 1, 'w1', 'poi_worker', 9, 999, 'f'.repeat(64), 0);
  insert.run(base - 30 * 1000, 2, 'w1', 'poi_worker', 9, 777, '0'.repeat(64), 1);

  const stats = db.getPoiRateStats(1, 300, {targetBlockIntervalSeconds: 60});
  assert.strictEqual(stats.window_seconds, 300, 'window is reported in seconds');
  assert.strictEqual(stats.network_poi_rate, 600 / 300, 'network rate uses accepted units inside the window only');
  assert.strictEqual(stats.network_poi_target, 120, 'target is network rate times the configured block interval');
  assert.strictEqual(stats.network_share_rate, 3 / 300, 'share rate counts accepted shares in the same window');
  assert.strictEqual(stats.cumulative_units, 1150, 'cumulative units are accounting-only totals over all time');
  assert.strictEqual(stats.cumulative_shares, 5, 'cumulative shares are accounting-only totals over all time');

  const w1 = stats.by_worker.find((r) => r.worker_id === 'w1');
  const w2 = stats.by_worker.find((r) => r.worker_id === 'w2');
  assert.ok(w1 && w2, 'per-worker rows are returned');
  assert.ok(Math.abs(w1.rate_units - 400 / 300) < 1e-12, 'w1 rate uses its in-window units');
  assert.ok(Math.abs(w1.share_rate - 2 / 300) < 1e-12, 'w1 share rate uses its in-window shares');
  assert.strictEqual(w1.cumulative_units, 900, 'w1 cumulative units include old accepted shares');
  assert.strictEqual(w1.cumulative_shares, 3, 'w1 cumulative shares include old accepted shares');
  assert.ok(Math.abs(w2.rate_units - 200 / 300) < 1e-12, 'w2 rate uses its in-window units');

  const custom = db.getPoiRateStats(1, 300, {shareRateWindowSeconds: 150, targetBlockIntervalSeconds: 120});
  assert.strictEqual(custom.network_poi_rate, 600 / 300, 'share window does not change the unit rate');
  assert.strictEqual(custom.network_share_rate, 2 / 150, 'share rate can use its own configured window');
  assert.strictEqual(custom.network_poi_target, 240, 'target respects the configured block interval');
  assert.strictEqual(db.getPoiRateStats(999, 300).network_poi_target, 1, 'target is clamped to at least one unit');

  console.log('PASS PoI session token derivation and rolling-window rate metrics');
} finally {
  db.close();
  fs.rmSync(dir, {recursive: true, force: true});
}
