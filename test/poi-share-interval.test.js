'use strict';

// Rapid Start/Stop must not mint accounting entries. A contribution share
// represents one contribution interval, so a second share from the same
// worker inside the configured minimum interval is rejected before it is
// persisted or counted.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../lib/db');
const {defaults} = require('../lib/config');

assert.strictEqual(defaults.metrics.min_share_interval_seconds, 50,
  'default minimum interval matches the 60s contribution timer with jitter tolerance');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miningpool-poi-interval-'));

function exercise(driver, file) {
  db.init({database: {type: driver, path: path.join(dir, file)}});
  assert.strictEqual(db.driver, driver);
  const workerId = 'toggle-worker';
  const base = {
    workerId, role: 'poi_worker', epoch: 1, units: 10,
    evidenceHashHex: 'a'.repeat(64), coinId: 1, authToken: 'auth',
    minShareIntervalSeconds: defaults.metrics.min_share_interval_seconds,
  };
  db.registerPoiWorker({workerId, operatorId: 'op', role: 'poi_worker', authToken: 'auth', coinId: 1});

  const first = db.submitPoiShare({...base});
  assert.strictEqual(first.ok, true, 'first contribution interval is accepted');

  assert.throws(
    () => db.submitPoiShare({...base, evidenceHashHex: 'b'.repeat(64)}),
    /share too frequent/,
    'a rapid second submission is rejected even with different evidence',
  );
  assert.throws(
    () => db.submitPoiShare({...base, workerId: 'other-worker', evidenceHashHex: 'c'.repeat(64)}),
    /worker/,
    'unknown worker cannot bypass the guard by changing identity',
  );

  let stats = db.getPoiRateStats(1, 300);
  assert.strictEqual(stats.cumulative_shares, 1, 'rejected shares never enter cumulative accounting');
  assert.strictEqual(stats.cumulative_units, 10, 'rejected units never enter cumulative accounting');

  // Age the accepted share past the interval; a genuine next contribution
  // interval must still be accepted.
  const oldTs = Date.now() - 2 * defaults.metrics.min_share_interval_seconds * 1000;
  if (driver === 'sqlite') {
    db._raw().prepare('UPDATE poi_shares SET ts=? WHERE evidence_hash_hex=?').run(oldTs, first.evidence_hash_hex);
  } else {
    db._json().poi_shares.find(s => s.evidence_hash_hex === first.evidence_hash_hex).ts = oldTs;
  }
  const next = db.submitPoiShare({...base, evidenceHashHex: 'd'.repeat(64)});
  assert.strictEqual(next.ok, true, 'a share after a full interval is accepted');
  stats = db.getPoiRateStats(1, 300);
  assert.strictEqual(stats.cumulative_shares, 2, 'both genuine accounting entries are kept');
  assert.strictEqual(stats.cumulative_units, 20);
  db.close();
}

try {
  exercise('sqlite', 'interval.db');
  exercise('json', 'interval.json');
  console.log('PASS PoI share interval rejects rapid start/stop accounting spam');
} finally {
  db.close();
  fs.rmSync(dir, {recursive: true, force: true});
}
