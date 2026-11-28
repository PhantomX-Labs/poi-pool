'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../lib/db');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miningpool-dbtest-'));
try {
  db.init({database: {type: 'json', path: path.join(dir, 'test.db')}});
  db.recordShare({address: 'addr1', worker: 'w1', difficulty: 1, valid: true, stale: false, ts: 100});
  db.recordBlock({height: 1, hash: 'aa', status: 'accepted', address: 'addr1', worker: 'w1', ts: 12345});
  db.recordBlock({height: 2, hash: null, status: 'rejected:bad-cb-type'});
  db.recordBlock({height: 2, hash: 'bb', status: 'accepted', ts: 12346});
  db.recordBlock({height: 3, hash: null, status: 'rejected:inconclusive'});

  const ov = db.getOverview();
  assert.strictEqual(ov.blocksFound, 2, 'blocksFound must count only node-accepted pool blocks');
  db.recordBlock({height: 4, hash: 'cc', status: 'accepted', address: 'addr3', worker: 'w3', ts: Date.now() - 1000});
  const ovNow = db.getOverview();
  assert.strictEqual(ovNow.blocksFound, 3, 'cumulative blocksFound includes the recent accepted block');
  assert.strictEqual(ovNow.blocks_found_24h, 1, 'blocks_found_24h counts only recent accepted pool blocks');
  assert.strictEqual(db.lastAcceptedBlockTs(1, 'addr1', 'w1'), 12345, 'worker last block found comes from accepted blocks only');
  assert.strictEqual(db.acceptedBlockCount(1, 'addr1', ''), 1, 'wallet solo-block count includes only accepted blocks');
  assert.strictEqual(db.acceptedBlockCount(1, 'addr1', 'w1'), 1, 'worker solo-block count includes only accepted blocks');
  assert.strictEqual(db.acceptedBlockCount(1, 'nobody', ''), 0, 'unknown wallet has no fabricated block count');
  assert.strictEqual(db.getWalletStats(1, 'addr1').blocks_found, 1, 'wallet stats expose the real accepted-block counter');
  assert.strictEqual(db.getWalletStats(1, 'addr1').valid_shares, 1, 'wallet stats expose recorded share counts');
  // Keep the worker visible in the public roster without adding hashrate weight.
  const liveWorker = Object.values(db._json().workers).find(w => w.worker === 'w1');
  liveWorker.last_seen = Date.now() - 1000;
  const workers = db.queryWorkers(1, {}).workers;
  assert.strictEqual(workers.find(w => w.worker === 'w1').last_block_found, 12345, 'worker API exposes last_block_found');
  db.updateBlockHash(1, 1, 'canonical-hash');
  assert.strictEqual(db.queryBlocks(1, {}).blocks.find(b => b.height === 1).hash, 'canonical-hash',
    'accepted block hash can be repaired from the canonical node hash');

  // Batched aggregates must produce the same values as the old per-row path.
  const nowTs = Date.now();
  db.recordShare({address: 'addr1', worker: 'w1', difficulty: 4, valid: true, stale: false, ts: nowTs - 1000});
  db.recordShare({address: 'addr2', worker: 'w2', difficulty: 8, valid: true, stale: false, ts: nowTs - 2000});
  const workers2 = db.queryWorkers(1, {}).workers;
  const w1 = workers2.find(w => w.worker === 'w1');
  const w2 = workers2.find(w => w.worker === 'w2');
  assert.ok(w1 && w1.hashrate > 0, 'batched hashrate works for the first worker');
  assert.ok(w2 && w2.hashrate > w1.hashrate, 'batched hashrate scales with recorded difficulty');
  const miners = db.queryMiners(1, {limit: 10}).miners;
  assert.ok(miners.find(m => m.address === 'addr1').hashrate > 0, 'batched miner hashrate is populated');
  assert.strictEqual(miners.find(m => m.address === 'addr1').last_block_found, 12345,
    'batched last block lookup stays correct');

  // PoI reward wallets resolve from real poi_workers/poi_shares records, not
  // from the legacy PoW miners table.
  db.registerPoiWorker({workerId: 'poi-w1', operatorId: 'poi-wallet', role: 'poi_worker', authToken: 'poi-secret', coinId: 1, capacityBytes: 104857600, declaredMbps: 1000, workerName: 'qt-wallet', address: 'poi-wallet-address'});
  db.submitPoiShare({workerId: 'poi-w1', role: 'poi_worker', epoch: 1, units: 12, evidenceHashHex: 'a'.repeat(64), coinId: 1, authToken: 'poi-secret', minShareIntervalSeconds: 0});
  const poiWallet = db.getWalletStats(1, 'poi-wallet-address');
  assert.ok(poiWallet && poiWallet.poi_mode === true, 'PoI reward wallet must resolve without a legacy miner row');
  assert.strictEqual(poiWallet.workers_count, 1, 'PoI wallet worker count comes from registered workers');
  assert.strictEqual(poiWallet.valid_shares, 1, 'PoI wallet share count comes from accepted contribution shares');
  assert.strictEqual(poiWallet.units, 12, 'PoI wallet contribution units come from accepted shares');
  assert.strictEqual(poiWallet.pending_balance, null, 'unavailable PoI pending balance must stay null');
  assert.strictEqual(db.getWalletStats(1, 'missing-wallet'), null, 'unknown wallet must not be fabricated');

  // Pool-counted measurement bytes and duration survive the JSON driver and
  // feed verified PoI Power (min(download, upload)) without touching declared capacity.
  db.recordPoiMeasurement({
    workerId: 'poi-w1', authToken: 'poi-secret', status: 'measured',
    downloadMbps: 100, uploadMbps: 50, rttMs: 12, jitterMs: 2,
    downloadBytes: 100 * 1024 * 1024, uploadBytes: 50 * 1024 * 1024,
    durationMs: 1000, evidenceHash: 'b'.repeat(64),
  });
  const measured = db.getPoiWorkerDetail(1, 'poi-w1').worker;
  assert.strictEqual(Number(measured.measured_bytes_download), 100 * 1024 * 1024);
  assert.strictEqual(Number(measured.measured_bytes_upload), 50 * 1024 * 1024);
  assert.strictEqual(Number(measured.measured_duration_ms), 1000);
  assert.strictEqual(Number(measured.capacity_bytes), 104857600, 'declared capacity stays configuration only');
  assert.ok(measured.declaration_warning.includes('PoI Power uses the verified value'));
  console.log('PASS blocksFound, last_block_found, hash repair, and batched miner/worker aggregates');
} finally {
  db.close();
  fs.rmSync(dir, {recursive: true, force: true});
}
