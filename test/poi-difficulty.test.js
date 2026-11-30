'use strict';

// Focused integration guard for display-only PoI Difficulty. Core calls are
// injected stubs; this test never contacts a live PhantomX node.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const db = require('../lib/db');
const {createHandler} = require('../lib/dashboard');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(base, url) {
  const res = await fetch(base + url);
  const text = await res.text();
  return {status: res.status, body: text ? JSON.parse(text) : null};
}

async function startServer(cfg, rpcStub) {
  const handler = createHandler(cfg, {
    rpc: rpcStub,
    poiBlockSync: {start: () => {}},
    payoutRunner: {start: () => {}},
  });
  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const handled = await handler(req, res);
    if (handled === false) {
      res.writeHead(404, {'Content-Type': 'application/json'});
      res.end('{}');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {server, base: `http://127.0.0.1:${server.address().port}`};
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miningpool-poi-difficulty-'));
  const servers = [];
  try {
    db.init({database: {type: 'sqlite', path: path.join(dir, 'difficulty.db')}});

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

    const coreDifficulty = '1.250000';
    const okRpc = {
      async callRpcAsync(rpcCfg, method) {
        if (method === 'getpoiinfo') {
          return {
            difficulty: coreDifficulty,
            blocktime_base_ms: '100000',
            target_block_interval_ms: '80000',
          };
        }
        if (method === 'getnetworkhashps') return 0;
        return {};
      },
    };
    const available = await startServer(cfg, okRpc);
    servers.push(available.server);
    await sleep(80);

    const status = await call(available.base, '/api/status');
    assert.strictEqual(status.status, 200);
    const body = status.body;
    assert.strictEqual(body.mode, 'proof_of_internet');
    assert.strictEqual(body.poi_difficulty, 1.25, 'the exact numeric Core value is exposed');
    assert.strictEqual(body.poi_difficulty_display, '1.250000', 'only six-decimal formatting is applied');
    assert.strictEqual(body.poi_difficulty_availability, 'available');
    assert.strictEqual(body.poi_difficulty_source, 'core_getpoiinfo');
    assert.strictEqual(body.poi_difficulty_reason, null);
    assert.deepStrictEqual(body.poi_difficulty_inputs, {
      blocktime_base_ms: 100000,
      target_block_interval_ms: 80000,
    });
    assert.ok(body.network.difficulty == null, 'PoW network difficulty stays unavailable in PoI mode');

    const failingRpc = {
      async callRpcAsync(rpcCfg, method) {
        if (method === 'getpoiinfo') throw new Error('Core is temporarily unavailable');
        if (method === 'getnetworkhashps') return 0;
        return {};
      },
    };
    const unavailable = await startServer(cfg, failingRpc);
    servers.push(unavailable.server);
    await sleep(80);

    const failed = await call(unavailable.base, '/api/status');
    assert.strictEqual(failed.status, 200);
    assert.strictEqual(failed.body.poi_difficulty, null, 'a failed Core read never fabricates a value');
    assert.strictEqual(failed.body.poi_difficulty_display, 'Not Available');
    assert.strictEqual(failed.body.poi_difficulty_availability, 'not_available');
    assert.strictEqual(failed.body.poi_difficulty_source, 'not_available');
    assert.ok(failed.body.poi_difficulty_reason.includes('Core is temporarily unavailable'));

    console.log('PASS PoI Difficulty is Core-sourced, formatted only, and fails closed');
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    for (const server of servers) await new Promise((resolve) => server.close(resolve));
    try { db.close(); } catch (_) {}
    fs.rmSync(dir, {recursive: true, force: true});
    // createHandler owns background interval timers in production.
    process.exit(process.exitCode || 0);
  }
})();
