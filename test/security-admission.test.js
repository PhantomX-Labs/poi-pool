'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const db = require('../lib/db');
const {createHandler} = require('../lib/dashboard');

function u64le(value) { const out = Buffer.alloc(8); out.writeBigUInt64LE(BigInt(value)); return out; }
function writeBytes(value) { return Buffer.concat([u64le(value.length), value]); }
function sha256d(value) { return crypto.createHash('sha256').update(crypto.createHash('sha256').update(value).digest()).digest(); }

function signedNodeIdentity() {
  const nodeKeys = crypto.generateKeyPairSync('ed25519');
  const operatorKeys = crypto.generateKeyPairSync('ed25519');
  const walletKeys = crypto.generateKeyPairSync('ed25519');
  const nodePubkey = nodeKeys.publicKey.export({format: 'der', type: 'spki'}).subarray(-32);
  const operatorPubkey = operatorKeys.publicKey.export({format: 'der', type: 'spki'}).subarray(-32);
  const walletPubkey = walletKeys.publicKey.export({format: 'der', type: 'spki'}).subarray(-32);
  const registeredAt = Math.floor(Date.now() / 1000);
  const expiresAt = registeredAt + 3600;
  const nonce = crypto.randomBytes(32);
  const walletAddress = walletPubkey.toString('hex');
  const networkEndpoint = '198.51.100.40:18740';
  const preimage = Buffer.concat([
    u64le(1), writeBytes(nodePubkey), writeBytes(operatorPubkey),
    writeBytes(Buffer.from(walletAddress)), writeBytes(Buffer.from(networkEndpoint)),
    u64le(registeredAt), u64le(expiresAt), writeBytes(nonce),
  ]);
  const digest = sha256d(Buffer.concat([Buffer.from('PHX/poi/identity/v1'), preimage]));
  const proofPreimage = Buffer.concat([
    u64le(1), writeBytes(nodePubkey), writeBytes(operatorPubkey), writeBytes(walletPubkey),
    writeBytes(Buffer.from(walletAddress)), u64le(registeredAt), u64le(expiresAt), writeBytes(nonce),
  ]);
  const operatorDigest = sha256d(Buffer.concat([Buffer.from('PHX/poi/ownership/operator/v1'), proofPreimage]));
  const walletDigest = sha256d(Buffer.concat([Buffer.from('PHX/poi/ownership/wallet/v1'), proofPreimage]));
  return {
    node_pubkey_hex: nodePubkey.toString('hex'),
    operator_pubkey_hex: operatorPubkey.toString('hex'),
    wallet_address: walletAddress,
    network_endpoint: networkEndpoint,
    registered_at: registeredAt,
    expires_at: expiresAt,
    version: 1,
    nonce_hex: nonce.toString('hex'),
    signature_hex: crypto.sign(null, digest, nodeKeys.privateKey).toString('hex'),
    ownership_wallet_pubkey_hex: walletPubkey.toString('hex'),
    ownership_operator_signature_hex: crypto.sign(null, operatorDigest, operatorKeys.privateKey).toString('hex'),
    ownership_wallet_signature_hex: crypto.sign(null, walletDigest, walletKeys.privateKey).toString('hex'),
  };
}

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let parsed = null;
        try { parsed = body ? JSON.parse(body) : null; } catch (_) {}
        handler(req, res, parsed);
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({
      base: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((done) => server.close(done)),
    }));
  });
}

async function call(base, route, body) {
  const response = await fetch(`${base}${route}`, {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify(body),
  });
  return {status: response.status, body: await response.json()};
}

(async () => {
  const stakeRequests = [];
  const stakeServer = await startServer((req, res, body) => {
    if (req.url === '/v1/stake/verify') {
      stakeRequests.push(body);
      const text = JSON.stringify({status: 'ok', data: {
        decision: 'VALID', authoritative: true, node_key: body.node_key, tx_ref: body.tx_ref,
        checks: {}, reason: 'ok',
      }});
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(text);
      return;
    }
    res.writeHead(404); res.end('{}');
  });

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phx-pool-stake-adm-'));
  const nowSeconds = Math.floor(Date.now() / 1000);
  const coin = {
    id: 1, name: 'PhantomX', symbol: 'PHX', enabled: true, primary: true,
    daemon_config: {rpc_protocol: 'phantomx', rpc_url: 'http://127.0.0.1:1', rpc_user: 'u', rpc_password: 'p'},
  };
  const runtime = {
    getActiveCoin: () => coin, getEnabledCoins: () => [coin], getCoins: () => [coin],
    getCoinBySymbolOrId: () => coin, getPublicConfig: () => ({coins: [coin]}),
    getSettings: () => ({}), getEffectiveFee: () => 0, onChange: () => {},
  };
  const store = {cleanupSessions: () => {}, getSession: () => null, addAudit: () => {}, getAdminStats: () => ({}), queryLogs: () => []};
  const cfg = {
    network: {protocol: 'phantomx', rpc_url: 'http://127.0.0.1:1', rpc_user: 'u', rpc_password: 'p', timeout: 5000},
    verification: {session_shared_secret: 'stake-test-secret'},
    metrics: {min_share_interval_seconds: 0},
    security_services: {
      enabled: true, require_policy_authority: true, require_stake_verifier: true,
      stake_verifier_url: stakeServer.base, timeout_ms: 1000,
      require_audit_sink: false,
    },
    _signed_anti_sybil_policy: {
      policy_id: 'stake-admission', version: 1, issued_at: nowSeconds - 1,
      expires_at: nowSeconds + 3600, revoked: false,
      anti_sybil: {
        require_verified_identity_remote: true,
        require_full_signed_identity_remote: true,
        require_operator_wallet_proof: true,
        max_nodes_per_operator: 10, max_nodes_per_wallet: 10,
      },
    },
    _adminStore: store, _runtime: runtime,
  };

  db.init({database: {type: 'sqlite', path: path.join(tempDir, 'pool.db')}});
  const rpcMock = {
    async callRpcAsync(_cfg, method) {
      if (method === 'anti_sybil_register_identity' || method === 'anti_sybil_verify_identity') {
        return {verified: true, node_pubkey_hex: arguments[2].node_pubkey_hex};
      }
      throw new Error(`unexpected rpc ${method}`);
    },
  };
  const handler = createHandler(cfg, {
    rpc: rpcMock,
    clientAddressFor: () => '203.0.113.42',
    poiCertificateClient: {async ensureCertificate() { return {status:'ok', certificate_hash:'c'.repeat(64), result:'valid', quorum_achieved:1, quorum_required:1, min_quorum:1, reused:false}; }},
    poiBlockFinalizer: {async finalizeLatest() { return {status:'not_finalized'}; }},
    poiBlockSync: {start(){}}, payoutRunner: {start(){}},
  });
  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const handled = await handler(req, res, parsed);
    if (handled === false) { res.writeHead(404); res.end('{}'); }
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const identity = signedNodeIdentity();
    const workerId = `stake/${identity.wallet_address}.w1`;

    // Missing stake proof is rejected when require_stake_verifier is true.
    const missing = await call(base, '/api/poi/register', {
      protocol_version: 2, worker_id: workerId, operator_id: identity.operator_pubkey_hex,
      address: identity.wallet_address, node_identity: identity,
    });
    assert.strictEqual(missing.status, 403, JSON.stringify(missing.body));
    assert.match(String(missing.body.error), /stake/i);

    // Valid stake proof is accepted and forwarded to verifier.
    stakeRequests.length = 0;
    const ok = await call(base, '/api/poi/register', {
      protocol_version: 2, worker_id: workerId, operator_id: identity.operator_pubkey_hex,
      address: identity.wallet_address, node_identity: identity,
      stake: {tx_ref: 'tx-stake-1', amount_atoms: 1000, locked_until: nowSeconds + 3600, expires_at: nowSeconds + 7200, required_min_atoms: 1, chain_tip_hash: 'ab'.repeat(32)},
    });
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
    assert.strictEqual(stakeRequests.length, 1);
    assert.strictEqual(stakeRequests[0].tx_ref, 'tx-stake-1');
    assert.strictEqual(stakeRequests[0].node_key, identity.node_pubkey_hex);

    console.log('security-admission tests passed');
  } finally {
    server.close();
    await stakeServer.close();
    try { fs.rmSync(tempDir, {recursive: true, force: true}); } catch (_) {}
  }
})().catch((err) => { console.error(err); process.exit(1); });
