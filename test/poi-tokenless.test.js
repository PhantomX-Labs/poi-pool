'use strict';

// Focused guards for the approved tokenless PhantomX worker protocol:
// protocol_version 2 has no auth token, version 1 keeps legacy fields as
// ignored compatibility input until the configured chain-height cutover.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const db = require('../lib/db');
const {loadConfig, defaults, WORKER_PROTOCOL_CURRENT, WORKER_PROTOCOL_MIN} = require('../lib/config');
const {createHandler} = require('../lib/dashboard');
const {createSpeedtestHandler} = require('../lib/speedtest');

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

async function withServer(handler, fn) {
  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const handled = await handler.handle(req, res, parsed);
    if (handled === false) {
      res.writeHead(404, {'Content-Type': 'application/json'});
      res.end('{}');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function exerciseDb(driver, filePath) {
  db.init({database: {type: driver, path: filePath}});
  const workerId = 'pool-1/tphx1db.worker-1';
  const base = {
    workerId,
    operatorId: 'db-op',
    role: 'poi_worker',
    coinId: 1,
    workerName: 'worker-1',
    address: 'tphx1db-worker-address',
    capacityBytes: '1 MiB',
    declaredMbps: 100,
  };
  db.registerPoiWorker(base);
  // Legacy token arguments are ignored, never compared against a stored hash.
  assert.strictEqual(db.authenticatePoiWorker(workerId, 'wrong-legacy-token').worker_id, workerId);
  const share = db.submitPoiShare({
    workerId, role: 'poi_worker', epoch: 1, units: 12,
    evidenceHashHex: 'a'.repeat(64), coinId: 1, minShareIntervalSeconds: 0,
  });
  assert.strictEqual(share.ok, true, 'tokenless share submission works');
  const cap = db.updatePoiWorkerCapacity(workerId, undefined, '2 MiB', 200);
  assert.strictEqual(cap.capacity_bytes, 2 * 1024 * 1024, 'capacity update works without a token');
  const offline = db.setPoiWorkerOffline(workerId, 'wrong-legacy-token');
  assert.strictEqual(offline.status, 'offline', 'offline works without a valid token');
  assert.strictEqual(db.getPoiWorkerDetail(1, workerId).worker.active, 0);

  assert.throws(() => db.registerPoiWorker({...base, workerId: 'bad-name', workerName: 'bad name!'}),
    /invalid worker_name/, 'worker_name charset is enforced');
  assert.doesNotThrow(() => db.registerPoiWorker({...base, workerId: 'legacy-label', address: 'poi-wallet'}),
    'legacy fixture-style addresses remain accepted');
  db.close();
}

function dashboardFixture(dir, chainHeightRef) {
  const coin = {
    id: 1, name: 'PhantomX', symbol: 'PHX', algorithm: 'PHR-256-YP', enabled: true, primary: true,
    fee_percent: 0, fee_enabled: false,
    daemon_config: {rpc_protocol: 'phantomx', rpc_url: 'http://127.0.0.1:19998'},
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
    metrics: {min_share_interval_seconds: 0, poi_rate_window_seconds: 300, share_rate_window_seconds: 300},
    _adminStore: store, _runtime: runtime,
  };
  const rpcStub = {
    async callRpcAsync(rpcCfg, method) {
      if (method === 'getpoiinfo') return {difficulty: '1', blocktime_base_ms: '60000', target_block_interval_ms: '60000'};
      if (method === 'getnetworkhashps') return 0;
      if (method === 'getblockcount') return chainHeightRef.height;
      return {};
    },
  };
  const handler = createHandler(cfg, {
    rpc: rpcStub,
    networkHeightFor: async () => {
      if (chainHeightRef.height == null) throw new Error('chain height unavailable');
      return chainHeightRef.height;
    },
    poiCertificateClient: {
      async ensureCertificate() {
        return {
          status: 'ok', certificate_hash: 'c'.repeat(64), result: 'valid',
          quorum_achieved: 1, quorum_required: 1, min_quorum: 1, reused: false,
        };
      },
    },
    poiBlockFinalizer: {async finalizeLatest() { return {status: 'not_finalized', reason: 'test stub'}; }},
    poiBlockSync: {start: () => {}},
    payoutRunner: {start: () => {}},
  });
  return handler;
}

const registerBody = (workerId, extra = {}) => ({
  worker_id: workerId,
  operator_id: 'tokenless-op',
  role: 'poi_worker',
  worker_name: 'worker-1',
  address: 'tphx1tokenless-address',
  capacity_bytes: '1 MiB',
  declared_mbps: 100,
  ...extra,
});

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miningpool-poi-tokenless-'));
  let server = null;
  try {
    assert.strictEqual(WORKER_PROTOCOL_CURRENT, 2);
    assert.strictEqual(WORKER_PROTOCOL_MIN, 1);
    const wp = defaults.worker_protocol;
    assert.strictEqual(wp.current_version, 2);
    assert.strictEqual(wp.min_version, 1);
    assert.strictEqual(wp.legacy_token_cutover_height, 8000);
    assert.strictEqual(wp.max_request_bytes, 16384);
    assert.strictEqual(wp.max_clock_skew_ms, 300000);
    assert.strictEqual(wp.challenge_ttl_ms, 120000);
    const configPath = path.join(dir, 'pool.yaml');
    fs.writeFileSync(configPath, 'worker_protocol:\n  legacy_token_cutover_height: 1234\n');
    const loaded = loadConfig(configPath);
    assert.strictEqual(loaded.worker_protocol.legacy_token_cutover_height, 1234, 'deep merge preserves overrides');
    assert.strictEqual(loaded.worker_protocol.max_request_bytes, 16384, 'deep merge keeps defaults');

    exerciseDb('sqlite', path.join(dir, 'tokenless.db'));
    exerciseDb('json', path.join(dir, 'tokenless.json'));

    db.init({database: {type: 'sqlite', path: path.join(dir, 'http.db')}});
    const chainHeightRef = {height: 100};
    const handler = dashboardFixture(dir, chainHeightRef);
    server = http.createServer(async (req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      const handled = await handler(req, res, parsed);
      if (handled === false) {
        res.writeHead(404, {'Content-Type': 'application/json'});
        res.end('{}');
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    const info = await call(base, '/api/poi/info');
    assert.strictEqual(info.status, 200);
    assert.strictEqual(info.body.protocol_version, 2);
    assert.strictEqual(info.body.worker_id, 'pool_id/address.workername', 'canonical worker_id format is advertised');
    assert.strictEqual(info.body.worker_protocol.min_version, 1);

    const registered = await call(base, '/api/poi/register', 'POST', registerBody('pool-1/tphx1alice.worker-1', {
      protocol_version: 2, future_field: 'ignored',
    }));
    assert.strictEqual(registered.status, 200, JSON.stringify(registered.body));
    assert.strictEqual(registered.body.worker_name, 'worker-1');

    const submitted = await call(base, '/api/poi/submit', 'POST', {
      worker_id: 'pool-1/tphx1alice.worker-1', protocol_version: 2,
      epoch: 1, units: 10, evidence_hash_hex: 'a'.repeat(64), future_field: 'ignored',
    });
    assert.strictEqual(submitted.status, 200, JSON.stringify(submitted.body));
    assert.strictEqual(submitted.body.ok, true, 'submit keeps certificate/finality flow with no auth token');

    const capacity = await call(base, '/api/poi/capacity', 'POST', {
      worker_id: 'pool-1/tphx1alice.worker-1', protocol_version: 2, capacity_bytes: '2 MiB', declared_mbps: 200,
    });
    assert.strictEqual(capacity.status, 200, JSON.stringify(capacity.body));
    const offline = await call(base, '/api/poi/offline', 'POST', {
      worker_id: 'pool-1/tphx1alice.worker-1', protocol_version: 2,
    });
    assert.strictEqual(offline.status, 200, JSON.stringify(offline.body));

    // Legacy v1 tokens are ignored during the compatibility window, even when
    // they are wrong. They are never forwarded as credentials.
    const legacy = await call(base, '/api/poi/register', 'POST', registerBody('legacy-worker', {
      protocol_version: 1, auth_token: 'wrong-old-token',
    }));
    assert.strictEqual(legacy.status, 200, JSON.stringify(legacy.body));
    const legacyShare = await call(base, '/api/poi/submit', 'POST', {
      worker_id: 'legacy-worker', protocol_version: 1, auth_token: 'another-wrong-token',
      epoch: 2, units: 7, evidence_hash_hex: 'b'.repeat(64),
    });
    assert.strictEqual(legacyShare.status, 200, JSON.stringify(legacyShare.body));
    const legacyOffline = await call(base, '/api/poi/offline', 'POST', {
      worker_id: 'legacy-worker', protocol_version: 1, authToken: 'wrong-camel-token',
    });
    assert.strictEqual(legacyOffline.status, 200, JSON.stringify(legacyOffline.body));

    const tokenBodies = [
      ['/api/poi/register', registerBody('v2-token-worker', {protocol_version: 2, auth_token: 'no'})],
      ['/api/poi/submit', {worker_id: 'legacy-worker', protocol_version: 2, authToken: 'no', epoch: 3, units: 1, evidence_hash_hex: 'd'.repeat(64)}],
      ['/api/poi/capacity', {worker_id: 'legacy-worker', protocol_version: 2, auth_token: 'no', capacity_bytes: '1 MiB'}],
      ['/api/poi/offline', {worker_id: 'legacy-worker', protocol_version: 2, auth_token: 'no'}],
    ];
    for (const [url, body] of tokenBodies) {
      const out = await call(base, url, 'POST', body);
      assert.strictEqual(out.status, 400, `${url} rejects auth_token with protocol_version 2`);
      assert.ok(out.body.error.includes('auth_token'), JSON.stringify(out.body));
    }

    const badVersion = await call(base, '/api/poi/register', 'POST', registerBody('future-worker', {protocol_version: 3}));
    assert.strictEqual(badVersion.status, 400, 'unsupported protocol versions are rejected');
    const badName = await call(base, '/api/poi/register', 'POST', registerBody('bad-name-worker', {
      protocol_version: 2, worker_name: 'bad/name!',
    }));
    assert.strictEqual(badName.status, 400, 'invalid worker_name is rejected over HTTP');

    // At/after cutover a v1 token is rejected, but tokenless v1 still works.
    chainHeightRef.height = 8000;
    const cutover = await call(base, '/api/poi/register', 'POST', registerBody('cutover-worker', {
      protocol_version: 1, auth_token: 'too-late',
    }));
    assert.strictEqual(cutover.status, 400, 'legacy token is rejected at cutover height');
    const cutoverTokenless = await call(base, '/api/poi/register', 'POST', registerBody('cutover-worker', {
      protocol_version: 1,
    }));
    assert.strictEqual(cutoverTokenless.status, 200, 'tokenless v1 remains accepted at cutover');

    // A missing RPC height must not fail closed: legacy v1 stays compatible.
    chainHeightRef.height = null;
    const noHeight = await call(base, '/api/poi/register', 'POST', registerBody('no-height-worker', {
      protocol_version: 1, auth_token: 'legacy-is-ignored',
    }));
    assert.strictEqual(noHeight.status, 200, 'failed height lookup keeps legacy v1 working');

    // Speedtest sessions are created from worker_id alone. All proof, ping and
    // attestation paths stay pool-observed and unchanged.
    db.registerPoiWorker({
      workerId: 'speed-tokenless', operatorId: 'speed-op', role: 'poi_worker', coinId: 1,
      workerName: 'speed', address: 'tphx1speed', capacityBytes: '1 MiB', declaredMbps: 100,
    });
    const speedtest = createSpeedtestHandler({db, allowPrivateClients: true});
    await withServer(speedtest, async (speedBase) => {
      const config = await call(speedBase, '/api/speedtest/config');
      assert.strictEqual(config.status, 200);
      assert.ok(config.body.endpoints.session.includes('worker_id'));
      assert.ok(!config.body.endpoints.session.includes('auth_token required'));
      const session = await call(speedBase, '/api/speedtest/session', 'POST', {
        protocol_version: 2, worker_id: 'speed-tokenless',
      });
      assert.strictEqual(session.status, 200, JSON.stringify(session.body));
      assert.strictEqual(session.body.worker_id, 'speed-tokenless');
      assert.ok(session.body.session_id, 'session is bound to the registered worker without a token');
      const speedV2Token = await call(speedBase, '/api/speedtest/session', 'POST', {
        protocol_version: 2, worker_id: 'speed-tokenless', auth_token: 'no',
      });
      assert.strictEqual(speedV2Token.status, 400, 'speedtest v2 rejects legacy tokens');
      const speedBadVersion = await call(speedBase, '/api/speedtest/session', 'POST', {
        protocol_version: 3, worker_id: 'speed-tokenless',
      });
      assert.strictEqual(speedBadVersion.status, 400, 'speedtest rejects unsupported versions');
      const unknown = await call(speedBase, '/api/speedtest/session', 'POST', {worker_id: 'unknown-tokenless'});
      assert.strictEqual(unknown.status, 401, 'unknown workers are still rejected');
    });
    speedtest.cleanup();

    console.log('PASS tokenless worker protocol: v2, ignored v1 tokens, cutover, worker name, tokenless speedtest');
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    try { db.close(); } catch (_) {}
    fs.rmSync(dir, {recursive: true, force: true});
    // createHandler owns background interval timers in production.
    process.exit(process.exitCode || 0);
  }
})();
