'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {StratumServer} = require('../lib/stratum');

const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

assert.strictEqual(new StratumServer({network: {protocol: 'phantomx'}}).isPhantomXProtocol(), true);
assert.strictEqual(new StratumServer({network: {rpc_type: 'phx'}}).isPhantomXProtocol(), true);
assert.strictEqual(new StratumServer({network: {}, _runtime: {getActiveCoin: () => ({daemon_config: {rpc_protocol: 'phantomx'}})}}).isPhantomXProtocol(), true);
assert.strictEqual(new StratumServer({network: {}}).isPhantomXProtocol(), false);

const stratumSrc = read('lib/stratum.js');
const start = stratumSrc.indexOf('if (this.isPhantomXProtocol()) {');
const end = stratumSrc.indexOf('const _tip = await', start);
assert.ok(start > -1 && end > start, 'PhantomX sync branch must exist before the PoW template path');
const branchCode = stratumSrc.slice(start, end)
  .split('\n')
  .filter((line) => !line.trim().startsWith('//'))
  .join('\n');
assert.ok(branchCode.includes("'getfinalityinfo'"), 'PhantomX sync must read real finality from the node');
assert.ok(branchCode.includes("'getcheckpointstatus'"), 'pool status must read checkpoint/resync state from Core');
assert.ok(branchCode.includes("'getblockreward', {height}"),
  'getblockreward must use named params; PhantomX Core ignores positional arrays');
assert.ok(branchCode.includes('this.rpcProbe('),
  'each PhantomX RPC read must preserve success/failure instead of .catch(() => null)');
assert.ok(branchCode.includes('this.rpcProbeState('),
  'RPC health must be derived from probe results');
assert.ok(!/state\.rpc = this\.rpcOkState\(nowTs\)/.test(branchCode),
  'PhantomX sync must not report unconditional RPC success');
assert.ok(!/callRpcAsync\([^,]+,\s*'getblocktemplate'/.test(branchCode),
  'PhantomX sync must not call PoW getblocktemplate');
assert.ok(!/callRpcAsync\([^,]+,\s*'submitblock'/.test(branchCode),
  'PhantomX sync must not call PoW submitblock');

assert.ok(read('config/pool.yaml').includes('protocol: "phantomx"'),
  'repository pool config must declare the PhantomX read-only RPC protocol');
assert.ok(read('lib/config.js').includes("network: {protocol: 'phantomx'"),
  'default config must declare the PhantomX read-only RPC protocol');
assert.ok(read('lib/rpc.js').includes("callEndpoint(endpoint, 'getblockchaininfo', {})"),
  'Admin Panel RPC tests must use named params instead of ignored positional arrays');
assert.ok(read('lib/rpc.js').includes("callEndpoint(endpoint, 'getbestblockhash', {})"),
  'Admin Panel fallback must also use named params');
assert.ok(!read('lib/stratum.js').includes("'validateaddress', [address]"),
  'address validation must not send an ignored positional array');

const probeServer = new StratumServer({network: {protocol: 'phantomx'}});
const failedState = probeServer.rpcProbeState(1000, [
  {ok: false, error: 'connect ECONNREFUSED 127.0.0.1:18740'},
  {ok: false, error: 'connect ECONNREFUSED 127.0.0.1:18740'},
]);
assert.strictEqual(failedState.ok, false, 'failed probes must not produce rpc.ok=true');
assert.ok(/ECONNREFUSED/.test(failedState.lastError), 'the real endpoint error must be visible');
assert.strictEqual(failedState.success_count, 0);
assert.strictEqual(failedState.failure_count, 2);

const healthyState = probeServer.rpcProbeState(2000, [{ok: true}, {ok: false, error: 'ignored'}]);
assert.strictEqual(healthyState.ok, true, 'a responding daemon must be reported healthy');
assert.strictEqual(healthyState.lastError, null);
assert.strictEqual(healthyState.lastOkAt, 2000);
assert.strictEqual(healthyState.success_count, 1);
assert.strictEqual(healthyState.failure_count, 1);

console.log('PASS PhantomX read-only RPC protocol guard');
