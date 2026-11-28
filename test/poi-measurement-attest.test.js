'use strict';

// Focused integration guards for Core-backed throughput attestations. All Core
// calls are injected stubs: this test never contacts a live PhantomX node.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const db = require('../lib/db');
const {loadConfig} = require('../lib/config');
const {createHandler} = require('../lib/dashboard');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

async function call(base, url, method = 'GET', body = null) {
  const opts = {method, headers: {}};
  if (body != null) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(base + url, opts);
  const text = await res.text();
  return {status: res.status, body: text ? JSON.parse(text) : null};
}

async function probe(base, workerId, authToken) {
  const session = await call(base, '/api/speedtest/session', 'POST', {
    worker_id: workerId, auth_token: authToken, download_mbps: 999999, upload_mbps: 999999,
  });
  assert.strictEqual(session.status, 200, JSON.stringify(session.body));
  const sid = session.body.session_id;
  const d1 = Buffer.from(await (await fetch(`${base}/api/speedtest/garbage?session=${sid}&ckSize=1`)).arrayBuffer());
  await sleep(120);
  const d2 = Buffer.from(await (await fetch(`${base}/api/speedtest/garbage?session=${sid}&ckSize=1`)).arrayBuffer());
  const upload = crypto.randomBytes(1024 * 1024);
  assert.strictEqual((await fetch(`${base}/api/speedtest/empty?session=${sid}`, {method: 'POST', body: upload})).status, 200);
  await sleep(120);
  assert.strictEqual((await fetch(`${base}/api/speedtest/empty?session=${sid}`, {method: 'POST', body: upload})).status, 200);
  const issued = await call(base, `/api/speedtest/ping?session=${sid}`);
  await call(base, `/api/speedtest/ping?session=${sid}`, 'POST', {ping_token: issued.body.ping_token});
  const proof = sha256(sha256(d1) + sha256(d2));
  return call(base, '/api/speedtest/finish', 'POST', {
    session_id: sid, worker_id: workerId, auth_token: authToken, download_proof: proof,
    download_mbps: 999999, upload_mbps: 999999,
  });
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miningpool-measurement-attest-'));
  let server = null;
  try {
    const configPath = path.join(dir, 'pool.yaml');
    fs.writeFileSync(configPath, 'network:\n  protocol: "phantomx"\n');
    const previousSecret = process.env.PHX_MEASUREMENT_SECRET;
    process.env.PHX_MEASUREMENT_SECRET = 'env-measurement-secret';
    const loaded = loadConfig(configPath);
    assert.strictEqual(loaded.verification.measurement_shared_secret, 'env-measurement-secret');
    if (previousSecret == null) delete process.env.PHX_MEASUREMENT_SECRET;
    else process.env.PHX_MEASUREMENT_SECRET = previousSecret;

    db.init({database: {type: 'sqlite', path: path.join(dir, 'attest.db')}});
    const workerId = 'attest-worker';
    const authToken = 'attest-auth';
    const rewardAddress = 'tphx1attest';
    const evidenceHash = 'd'.repeat(64);
    db.registerPoiWorker({
      workerId, operatorId: 'attest-op', role: 'poi_worker', authToken, coinId: 1,
      workerName: 'qt-wallet', address: rewardAddress, capacityBytes: 1024 * 1024 * 1024,
      declaredMbps: 8192,
    });
    db.submitPoiShare({
      workerId, role: 'poi_worker', epoch: 7, units: 12, evidenceHashHex: evidenceHash,
      coinId: 1, authToken, minShareIntervalSeconds: 0,
    });

    const coin = {
      id: 1, name: 'PhantomX', symbol: 'PHX', algorithm: 'PHR-256-YP', enabled: true, primary: true,
      fee_percent: 0, fee_enabled: false,
      daemon_config: {
        rpc_protocol: 'phantomx', rpc_url: 'http://127.0.0.1:19998',
        rpc_user: 'rpc-user', rpc_password: 'rpc-pass',
      },
    };
    const runtime = {
      getActiveCoin: () => coin,
      getEnabledCoins: () => [coin],
      getCoins: () => [coin],
      getCoinBySymbolOrId: () => coin,
      getPublicConfig: () => ({coins: [coin]}),
      getSettings: () => ({}),
      getEffectiveFee: () => 0,
      onChange: () => {},
    };
    const store = {
      cleanupSessions: () => {}, getSession: () => null, addAudit: () => {},
      getAdminStats: () => ({}), queryLogs: () => [],
    };
    const cfg = {
      network: {protocol: 'phantomx', rpc_url: 'http://127.0.0.1:1', rpc_user: '', rpc_password: '', timeout: 100},
      verification: {session_shared_secret: 'session-secret', measurement_shared_secret: 'measurement-secret'},
      metrics: {poi_rate_window_seconds: 300, share_rate_window_seconds: 300},
      speedtest: {allow_private_clients: true},
      _adminStore: store, _runtime: runtime,
    };

    const calls = [];
    let attestDecision = {ok: true};
    let failWithdraw = false;
    const rpcStub = {
      async callRpcAsync(rpcCfg, method, params) {
        calls.push({rpcCfg, method, params});
        if (method === 'poi_measurement_attest') return attestDecision;
        if (method === 'poi_measurement_withdraw') {
          if (failWithdraw) throw new Error('Core is temporarily unavailable');
          return {ok: true};
        }
        if (method === 'getnetworkhashps') return 0;
        return {};
      },
    };
    const handler = createHandler(cfg, {
      rpc: rpcStub,
      poiBlockSync: {start: () => {}},
      payoutRunner: {start: () => {}},
    });
    server = http.createServer(async (req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      const handled = await handler(req, res);
      if (handled === false) {
        res.writeHead(404, {'Content-Type': 'application/json'});
        res.end('{}');
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    const done = await probe(base, workerId, authToken);
    assert.strictEqual(done.status, 200, JSON.stringify(done.body));
    assert.strictEqual(done.body.ok, true, JSON.stringify(done.body));
    assert.strictEqual(done.body.attestation_status, 'accepted');
    const attestCall = calls.find((c) => c.method === 'poi_measurement_attest');
    assert.ok(attestCall, 'a successful probe is attested to Core');
    assert.strictEqual(attestCall.rpcCfg.network.endpoints[0].url, 'http://127.0.0.1:19998',
      'attestation uses coin-specific RPC configuration');
    const p = attestCall.params;
    assert.deepStrictEqual(Object.keys(p).sort(), [
      'download_bytes_per_sec', 'epoch', 'evidence_hash_hex', 'reward_address', 'sample_at_ms',
      'signature', 'upload_bytes_per_sec', 'worker_id',
    ]);
    assert.strictEqual(p.worker_id, workerId);
    assert.strictEqual(p.epoch, 7);
    assert.strictEqual(p.reward_address, rewardAddress);
    assert.strictEqual(p.evidence_hash_hex, evidenceHash);
    assert.strictEqual(p.download_bytes_per_sec, done.body.measured_download_bytes_per_sec);
    assert.strictEqual(p.upload_bytes_per_sec, done.body.measured_upload_bytes_per_sec);
    assert.ok(!JSON.stringify(p).includes('999999'), 'client-supplied Mbps are never attested');
    const canonical = `pool_measurement_v1|${p.worker_id}|${p.epoch}|${p.reward_address}|${p.evidence_hash_hex}|${p.download_bytes_per_sec}|${p.upload_bytes_per_sec}|${p.sample_at_ms}`;
    assert.strictEqual(p.signature, sha256(`${sha256('measurement-secret')}|${canonical}`),
      'signature uses the double-sha256 scheme and the measurement secret');

    const status = await call(base, '/api/status');
    assert.strictEqual(status.status, 200);
    const stored = db.getPoiWorkerDetail(1, workerId).worker;
    const dashboardDl = Math.round(Number(stored.measured_bytes_download) * 1000 / Number(stored.measured_duration_ms));
    const dashboardUl = Math.round(Number(stored.measured_bytes_upload) * 1000 / Number(stored.measured_duration_ms));
    const effective = Math.min(dashboardDl, dashboardUl);
    assert.strictEqual(status.body.capacity_source, 'pool_verified_throughput');
    assert.strictEqual(status.body.poi_power_bytes_per_sec, effective,
      'PoI Power is the verified effective rate, not declared capacity');
    assert.strictEqual(status.body.poi_power_bytes, effective);
    assert.strictEqual(status.body.poi_bandwidth_mib_s, Number((effective / (1024 * 1024)).toFixed(3)));
    assert.ok(/^\d+\.\d{3} (B|KiB|MiB|GiB|TiB|PiB|EiB|ZiB)\/s$/.test(status.body.poi_power_display));
    assert.strictEqual(status.body.poi_measured_download_bytes_per_sec, dashboardDl);
    assert.strictEqual(status.body.poi_measured_upload_bytes_per_sec, dashboardUl);
    assert.strictEqual(status.body.poi_measurement_status, 'verified');
    assert.strictEqual(status.body.declared_capacity_bytes, 1024 * 1024 * 1024);
    assert.ok(status.body.poi_measurement_note.includes('verified pool-observed throughput'));
    for (const key of ['cumulative_units', 'cumulative_shares']) {
      assert.ok(!(key in status.body), `${key} must not be in the public status payload`);
      assert.ok(!(key in status.body.pool), `${key} must not be in the public pool payload`);
      assert.ok(!(key in status.body.poi_rate_stats), `${key} must not be in public rate stats`);
    }
    const realtime = await call(base, '/api/realtime/status');
    assert.ok(!('cumulative_units' in realtime.body) && !('cumulative_shares' in realtime.body));
    assert.ok(!('cumulative_units' in realtime.body.poi_rate_stats));
    const internal = await call(base, '/api/poi/workers');
    assert.ok('cumulative_units' in internal.body && 'cumulative_shares' in internal.body,
      'internal PoI APIs keep cumulative accounting fields');
    assert.ok('cumulative_units' in internal.body.workers[0]);

    attestDecision = {ok: false, reason: 'Core rejected the attestation: insufficient evidence'};
    const rejected = await probe(base, workerId, authToken);
    assert.strictEqual(rejected.body.ok, false, JSON.stringify(rejected.body));
    assert.strictEqual(rejected.body.attestation_status, 'failed');
    assert.ok(rejected.body.attestation_reason.includes('insufficient evidence'));
    const kept = db.getPoiWorkerDetail(1, workerId);
    assert.strictEqual(kept.worker.measurement_status, 'measured',
      'a Core rejection keeps the pool measurement record');
    attestDecision = {ok: true};

    const offline = await call(base, '/api/poi/offline', 'POST', {worker_id: workerId, auth_token: authToken});
    assert.strictEqual(offline.status, 200, JSON.stringify(offline.body));
    const withdrawCall = calls.find((c) => c.method === 'poi_measurement_withdraw');
    assert.ok(withdrawCall, 'offline withdraws the Core attestation');
    assert.deepStrictEqual(Object.keys(withdrawCall.params).sort(), ['signature', 'worker_id']);
    const withdrawCanonical = `pool_measurement_withdraw_v1|${workerId}`;
    assert.strictEqual(withdrawCall.params.signature,
      sha256(`${sha256('measurement-secret')}|${withdrawCanonical}`));

    failWithdraw = true;
    const offlineUnavailable = await call(base, '/api/poi/offline', 'POST', {worker_id: workerId, auth_token: authToken});
    assert.strictEqual(offlineUnavailable.status, 200, 'offline must not fail when Core is unavailable');

    console.log('PASS Core throughput attestation, verified PoI Power signature, withdraw, and public payload guards');
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    try { db.close(); } catch (_) {}
    fs.rmSync(dir, {recursive: true, force: true});
    // createHandler owns background interval timers in production; the focused
    // test exits explicitly after all assertions have completed.
    process.exit(process.exitCode || 0);
  }
})();
