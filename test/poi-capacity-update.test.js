'use strict';

// Re-registering a PoI worker is an identity-bound settings update. The pool
// must expose the wallet's current bandwidth capacity, otherwise a 1 MB wallet
// would keep advertising the old 100 MB capacity after Apply Settings.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../lib/db');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miningpool-poi-capacity-'));

function exercise(driver, file) {
  db.init({database: {type: driver, path: path.join(dir, file)}});
  assert.strictEqual(db.driver, driver);
  const workerId = 'capacity-worker';
  const base = {
    workerId, operatorId: 'capacity-op', role: 'poi_worker',
    authToken: 'capacity-auth', coinId: 1, workerName: 'qt-wallet',
    address: 'tphx1capacity',
  };

  db.registerPoiWorker({
    ...base,
    capacityBytes: 104857600,
    meta: {bandwidth_limit: '100 MB', domain: '', network: 'testnet'},
  });
  let detail = db.getPoiWorkerDetail(1, workerId);
  assert.strictEqual(detail.ok, true);
  assert.strictEqual(Number(detail.worker.capacity_bytes), 104857600);
  assert.strictEqual(detail.worker.meta.bandwidth_limit, '100 MB');

  const updated = db.registerPoiWorker({
    ...base,
    capacityBytes: 1048576,
    meta: {bandwidth_limit: '1 MB', domain: 'example.test', network: 'testnet'},
  });
  assert.strictEqual(updated.updated, true, 'same identity is an update, not a duplicate');
  assert.strictEqual(updated.capacity_bytes, 1048576);

  detail = db.getPoiWorkerDetail(1, workerId);
  assert.strictEqual(Number(detail.worker.capacity_bytes), 1048576, 'stored pool capacity follows the 1 MB setting');
  assert.strictEqual(detail.worker.meta.bandwidth_limit, '1 MB', 'stored pool meta follows the 1 MB setting');
  assert.strictEqual(detail.worker.meta.domain, 'example.test');

  db.registerPoiWorker({
    ...base,
    workerId: 'capacity-worker-2',
    operatorId: 'capacity-op-2',
    capacityBytes: 2 * 1048576,
    meta: {bandwidth_limit: '2 MB', domain: '', network: 'testnet'},
  });
  const list = db.listPoiWorkers(1, {limit: 500});
  assert.strictEqual(list.workers.length, 2, 'listPoiWorkers returns every worker, not one aggregated row');
  const listed = list.workers.find(w => w.worker_id === workerId);
  assert.ok(listed, 'worker is still listed once');
  assert.strictEqual(Number(listed.capacity_bytes), 1048576);
  db.close();
}

try {
  exercise('sqlite', 'capacity.db');
  exercise('json', 'capacity.json');
  console.log('PASS PoI re-register updates advertised worker capacity');
} finally {
  db.close();
  fs.rmSync(dir, {recursive: true, force: true});
}
