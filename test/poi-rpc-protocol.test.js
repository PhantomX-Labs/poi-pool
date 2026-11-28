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
assert.ok(!/callRpcAsync\([^,]+,\s*'getblocktemplate'/.test(branchCode),
  'PhantomX sync must not call PoW getblocktemplate');
assert.ok(!/callRpcAsync\([^,]+,\s*'submitblock'/.test(branchCode),
  'PhantomX sync must not call PoW submitblock');

assert.ok(read('config/pool.yaml').includes('protocol: "phantomx"'),
  'repository pool config must declare the PhantomX read-only RPC protocol');
assert.ok(read('lib/config.js').includes("network: {protocol: 'phantomx'"),
  'default config must declare the PhantomX read-only RPC protocol');

console.log('PASS PhantomX read-only RPC protocol guard');
