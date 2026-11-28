'use strict';

// Exercises the SQLite branch of the batched list queries. The JSON driver has
// its own test; without this file a broken GROUP BY could ship unnoticed.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../lib/db');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miningpool-sqlitetest-'));
try {
  db.init({database: {type: 'sqlite', path: path.join(dir, 'test.db')}});
  assert.strictEqual(db.driver, 'sqlite', 'SQLite driver must be available for this regression test');

  const ts = Date.now();
  db.recordShare({coin_id: 1, address: 'addr1', worker: 'w1', difficulty: 4, weight: 4, valid: true, stale: false, ts: ts - 1000});
  db.recordShare({coin_id: 1, address: 'addr2', worker: 'w2', difficulty: 8, weight: 8, valid: true, stale: false, ts: ts - 2000});
  db.recordShare({coin_id: 1, address: 'addr2', worker: 'w2', difficulty: 99, weight: 99, valid: false, stale: false, ts: ts - 500});
  db.recordBlock({coin_id: 1, height: 10, hash: 'h1', status: 'accepted', address: 'addr1', worker: 'w1', reward: 2, ts: ts - 5000});
  db.recordBlock({coin_id: 1, height: 9, hash: 'h0', status: 'accepted', address: 'addr1', worker: 'w1', reward: 2, ts: ts - 25 * 3600 * 1000});
  const ov = db.getOverview(1);
  assert.strictEqual(ov.blocksFound, 2, 'cumulative blocksFound includes accepted blocks outside the 24h window');
  assert.strictEqual(ov.blocks_found_24h, 1, 'SQLite blocks_found_24h excludes blocks older than 24 hours');

  const workers = db.queryWorkers(1, {limit: 50}).workers;
  const w1 = workers.find((w) => w.worker === 'w1');
  const w2 = workers.find((w) => w.worker === 'w2');
  assert.ok(w1 && w1.hashrate > 0, 'batched SQLite worker hashrate is populated');
  assert.ok(w2 && w2.hashrate > w1.hashrate, 'invalid shares must not inflate batched hashrate');

  const miners = db.queryMiners(1, {limit: 50}).miners;
  const m1 = miners.find((m) => m.address === 'addr1');
  assert.ok(m1 && m1.hashrate > 0, 'batched SQLite miner hashrate is populated');
  assert.strictEqual(m1.last_block_found, ts - 5000, 'batched SQLite last block lookup is correct');

  const wallet = db.getWalletStats(1, 'addr1');
  assert.ok(wallet && wallet.workers.length, 'wallet stats still return enriched workers on SQLite');

  // SQLite listPoiWorkers must retain pool-counted bytes/duration so the
  // dashboard can compute verified effective throughput instead of declared capacity.
  db.registerPoiWorker({
    workerId: 'measured-worker', operatorId: 'measured-op', role: 'poi_worker',
    authToken: 'measured-auth', coinId: 1, capacityBytes: 1024 * 1024 * 1024,
    declaredMbps: 8000, workerName: 'qt-wallet', address: 'measured-address',
  });
  db.recordPoiMeasurement({
    workerId: 'measured-worker', authToken: 'measured-auth', status: 'measured',
    downloadMbps: 100, uploadMbps: 50, rttMs: 11, jitterMs: 1,
    downloadBytes: 200 * 1024 * 1024, uploadBytes: 100 * 1024 * 1024,
    durationMs: 2000, evidenceHash: 'c'.repeat(64),
  });
  const listed = db.listPoiWorkers(1, {limit: 50}).workers.find(w => w.worker_id === 'measured-worker');
  assert.ok(listed, 'verified worker is listed on SQLite');
  assert.strictEqual(Number(listed.measured_bytes_download), 200 * 1024 * 1024);
  assert.strictEqual(Number(listed.measured_bytes_upload), 100 * 1024 * 1024);
  assert.strictEqual(Number(listed.measured_duration_ms), 2000);
  assert.strictEqual(Number(listed.capacity_bytes), 1024 * 1024 * 1024);

  // Offline stale workers disappear from every public list/count after five
  // minutes, but internal accounting can still include them for payouts.
  db.registerPoiWorker({
    workerId: 'stale-worker', operatorId: 'stale-op', role: 'poi_worker',
    authToken: 'stale-auth', coinId: 1, capacityBytes: 1024,
    declaredMbps: 50, workerName: 'stale-wallet', address: 'stale-address',
  });
  db._raw().prepare(`UPDATE poi_workers SET last_seen=? WHERE worker_id='stale-worker'`)
    .run(Date.now() - 6 * 60 * 1000);
  assert.strictEqual(db.listPoiWorkers(1, {limit: 50}).workers.some(w => w.worker_id === 'stale-worker'), false,
    'a worker unseen for more than five minutes must be hidden publicly');
  assert.strictEqual(db.listPoiWorkers(1, {limit: 50, includeOffline: true}).workers.some(w => w.worker_id === 'stale-worker'), true,
    'accounting must still see the offline worker for owed contributions');
  const stats = db.getPoiPoolStats(1, null);
  assert.strictEqual(stats.totals.workers >= 1, true);
  assert.ok(stats.workers.every(r => Number(r.c) >= 0));
  console.log('PASS SQLite batched miner/worker/wallet queries');
} finally {
  db.close();
  fs.rmSync(dir, {recursive: true, force: true});
}
