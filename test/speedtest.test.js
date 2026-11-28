'use strict';

// Real LibreSpeed-compatible probe with pool-side verification: measured
// values must come from transferred bytes, proof-of-receipt, and ping echoes.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const db = require('../lib/db');
const {createSpeedtestHandler, CHUNK_BYTES, isLocalAddress} = require('../lib/speedtest');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

async function jsonFetch(url, options = {}) {
  const res = await fetch(url, options);
  return {status: res.status, body: await res.json()};
}

async function withServer(handler, fn) {
  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    await handler.handle(req, res, parsed);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    handler.cleanup();
  }
}

function registerWorker(workerId, authToken) {
  db.registerPoiWorker({
    workerId,
    operatorId: 'speedtest-op',
    role: 'poi_worker',
    authToken,
    coinId: 1,
    workerName: 'qt-wallet',
    address: `tphx1${workerId}`,
    capacityBytes: 1024 * 1024 * 1024,
    declaredMbps: 8192,
    meta: {bandwidth_limit: '1 GB'},
  });
}

async function createSession(base, workerId, authToken) {
  const out = await jsonFetch(`${base}/api/speedtest/session`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({worker_id: workerId, auth_token: authToken}),
  });
  assert.strictEqual(out.status, 200, JSON.stringify(out.body));
  assert.strictEqual(out.body.ok, true);
  assert.strictEqual(out.body.worker_id, workerId);
  assert.strictEqual(out.body.value_source, 'pool_observed');
  return out.body.session_id;
}

async function transferPhase(base, sid) {
  const d1 = Buffer.from(await (await fetch(`${base}/api/speedtest/garbage?session=${sid}&ckSize=1`)).arrayBuffer());
  assert.strictEqual(d1.length, CHUNK_BYTES, 'garbage endpoint sends real 1 MiB binary chunks');
  await sleep(300);
  const d2 = Buffer.from(await (await fetch(`${base}/api/speedtest/garbage?session=${sid}&ckSize=1`)).arrayBuffer());
  assert.strictEqual(d2.length, CHUNK_BYTES);

  const upload = crypto.randomBytes(CHUNK_BYTES);
  const up1 = await fetch(`${base}/api/speedtest/empty?session=${sid}`, {method: 'POST', body: upload});
  assert.strictEqual(up1.status, 200);
  await sleep(300);
  const up2 = await fetch(`${base}/api/speedtest/empty?session=${sid}`, {method: 'POST', body: upload});
  assert.strictEqual(up2.status, 200);

  return sha256(sha256(d1) + sha256(d2));
}

async function pingPhase(base, sid) {
  for (let i = 0; i < 3; ++i) {
    const issued = await jsonFetch(`${base}/api/speedtest/ping?session=${sid}`);
    assert.strictEqual(issued.body.ok, true);
    const echoed = await jsonFetch(`${base}/api/speedtest/ping?session=${sid}`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({ping_token: issued.body.ping_token}),
    });
    assert.strictEqual(echoed.body.ok, true, JSON.stringify(echoed.body));
  }
}

async function finish(base, sid, workerId, authToken, proof) {
  return jsonFetch(`${base}/api/speedtest/finish`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      session_id: sid,
      worker_id: workerId,
      auth_token: authToken,
      download_proof: proof,
      rtt_ms: 9999,
      jitter_ms: 9999,
      download_mbps: 999999,
      upload_mbps: 999999,
    }),
  });
}

async function exercise(driver, file) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miningpool-speedtest-'));
  db.init({database: {type: driver, path: path.join(dir, file)}});
  const workerId = 'speedtest-worker';
  const authToken = 'speedtest-auth';
  registerWorker(workerId, authToken);

  const attestations = [];
  let rejectNextAttestation = false;
  const speedtest = createSpeedtestHandler({
    db,
    allowPrivateClients: true,
    attestMeasurement: async (payload) => {
      attestations.push(payload);
      if (rejectNextAttestation) return {ok: false, reason: 'Core rejected the attestation: test rejection'};
      return {ok: true, reason: 'Core accepted the attestation: test'};
    },
    withdrawMeasurement: async () => ({ok: true}),
  });
  try {
    await withServer(speedtest, async (base) => {
      const cfg = await jsonFetch(`${base}/api/speedtest/config`);
      assert.strictEqual(cfg.body.ok, true);
      assert.strictEqual(cfg.body.chunk_bytes, CHUNK_BYTES);
      assert.strictEqual(cfg.body.value_source, 'pool_observed');
      assert.strictEqual(cfg.body.private_clients_allowed, true);

      const unauth = await jsonFetch(`${base}/api/speedtest/session`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({}),
      });
      assert.strictEqual(unauth.status, 401, 'sessions require a registered worker');

      // A forged proof must never be stored as a measurement.
      const badSid = await createSession(base, workerId, authToken);
      await transferPhase(base, badSid);
      await pingPhase(base, badSid);
      const bad = await finish(base, badSid, workerId, authToken, '0'.repeat(64));
      assert.strictEqual(bad.status, 400, JSON.stringify(bad.body));
      assert.ok(bad.body.error.includes('proof'), 'forged download proof is rejected');
      const badDetail = db.getPoiWorkerDetail(1, workerId);
      assert.strictEqual(badDetail.worker.measurement_status, 'failed');
      assert.strictEqual(Number(badDetail.worker.measured_download_mbps), 0);
      assert.strictEqual(attestations.length, 0, 'a forged proof must never be attested to Core');

      // A real probe proves receipt of random bytes; RTT comes from ping echo.
      const sid = await createSession(base, workerId, authToken);
      const proof = await transferPhase(base, sid);
      await pingPhase(base, sid);
      const done = await finish(base, sid, workerId, authToken, proof);
      assert.strictEqual(done.status, 200, JSON.stringify(done.body));
      assert.strictEqual(done.body.ok, true);
      assert.strictEqual(done.body.value_source, 'pool_observed');
      assert.strictEqual(done.body.download_proof_verified, true);
      assert.strictEqual(done.body.rtt_source, 'pool_ping_echo');
      assert.strictEqual(done.body.ping_samples, 3);
      assert.ok(done.body.measured_download_mbps > 0);
      assert.ok(done.body.measured_upload_mbps > 0);
      assert.notStrictEqual(done.body.measured_rtt_ms, 9999, 'client-reported RTT is ignored');
      assert.notStrictEqual(done.body.measured_jitter_ms, 9999, 'client-reported jitter is ignored');
      assert.strictEqual(done.body.declaration_status, 'mismatch');
      assert.ok(done.body.declaration_warning.includes('PoI Power'));
      assert.strictEqual(done.body.attestation_status, 'accepted');
      assert.strictEqual(done.body.attestation_reason, 'Core accepted the attestation: test');
      assert.strictEqual(attestations.length, 1, 'one successful probe produces one Core attestation');
      const attested = attestations[0];
      assert.strictEqual(attested.workerId, workerId);
      assert.strictEqual(attested.downloadBytesPerSec,
        Math.round(done.body.measured_download_bytes * 1000 / done.body.download_duration_ms));
      assert.strictEqual(attested.uploadBytesPerSec,
        Math.round(done.body.measured_upload_bytes * 1000 / done.body.upload_duration_ms));
      assert.strictEqual(done.body.measured_download_bytes_per_sec, attested.downloadBytesPerSec);
      assert.strictEqual(done.body.measured_upload_bytes_per_sec, attested.uploadBytesPerSec);
      assert.ok(Number.isInteger(attested.sampleAtMs) && attested.sampleAtMs > 0);
      assert.ok(!('download_mbps' in attested) && !('upload_mbps' in attested) &&
        !('measured_download_mbps' in attested) && !('measured_upload_mbps' in attested),
      'client-supplied Mbps must never reach the attestation callback');
      assert.ok(!JSON.stringify(attested).includes('999999'), 'forged Mbps values are never forwarded');

      const detail = db.getPoiWorkerDetail(1, workerId);
      assert.strictEqual(detail.ok, true);
      assert.strictEqual(detail.worker.measurement_status, 'measured');
      assert.strictEqual(Number(detail.worker.capacity_bytes), 1024 * 1024 * 1024, 'declared capacity is unchanged');
      assert.ok(Number(detail.worker.measured_download_mbps) > 0);
      assert.notStrictEqual(Number(detail.worker.measured_rtt_ms), 9999);
      assert.strictEqual(detail.worker.declaration_status, 'mismatch');

      // A Core rejection is not reported as a verified success to the wallet,
      // but the pool-observed measurement record is kept.
      rejectNextAttestation = true;
      const rejectedSid = await createSession(base, workerId, authToken);
      const rejectedProof = await transferPhase(base, rejectedSid);
      await pingPhase(base, rejectedSid);
      const rejected = await finish(base, rejectedSid, workerId, authToken, rejectedProof);
      assert.strictEqual(rejected.body.ok, false);
      assert.strictEqual(rejected.body.attestation_status, 'failed');
      assert.ok(rejected.body.attestation_reason.includes('test rejection'));
      assert.ok(rejected.body.error.includes('test rejection'));
      const rejectedDetail = db.getPoiWorkerDetail(1, workerId);
      assert.strictEqual(rejectedDetail.worker.measurement_status, 'measured',
        'the pool measurement record is retained even when Core rejects');
      assert.ok(Number(rejectedDetail.worker.measured_bytes_download) > 0);
    });
  } finally {
    db.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

(async () => {
  try {
    assert.strictEqual(isLocalAddress('127.0.0.1'), true);
    assert.strictEqual(isLocalAddress('10.0.0.5'), true);
    assert.strictEqual(isLocalAddress('::1'), true);
    assert.strictEqual(isLocalAddress('203.0.113.10'), true);
    assert.strictEqual(isLocalAddress('8.8.8.8'), false);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miningpool-speedtest-local-'));
    db.init({database: {type: 'sqlite', path: path.join(dir, 'local.db')}});
    registerWorker('local-worker', 'local-auth');
    const strictHandler = createSpeedtestHandler({db});
    await withServer(strictHandler, async (base) => {
      const out = await jsonFetch(`${base}/api/speedtest/session`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({worker_id: 'local-worker', auth_token: 'local-auth'}),
      });
      assert.strictEqual(out.status, 403, 'loopback probes are rejected by default');
      assert.ok(out.body.error.includes('public network address'));
    });
    db.close();
    fs.rmSync(dir, {recursive: true, force: true});

    await exercise('sqlite', 'speedtest.db');
    await exercise('json', 'speedtest.json');
    console.log('PASS verified speedtest: real bytes, Core attestation, pool RTT, no loopback or forged values');
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  }
})();
