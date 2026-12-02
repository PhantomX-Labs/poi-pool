'use strict';

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const os = require('os');
const path = require('path');
const db = require('../lib/db');
const rpc = require('../lib/rpc');
const {createHandler} = require('../lib/dashboard');

function u64le(value) {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value));
  return out;
}

function writeBytes(value) {
  return Buffer.concat([u64le(value.length), value]);
}

function sha256d(value) {
  return crypto.createHash('sha256').update(
    crypto.createHash('sha256').update(value).digest()
  ).digest();
}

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
  // Core accepts the raw wallet public key hex as an address binding.
  const walletAddress = walletPubkey.toString('hex');
  const networkEndpoint = '198.51.100.40:18740';
  const preimage = Buffer.concat([
    u64le(1),
    writeBytes(nodePubkey),
    writeBytes(operatorPubkey),
    writeBytes(Buffer.from(walletAddress)),
    writeBytes(Buffer.from(networkEndpoint)),
    u64le(registeredAt),
    u64le(expiresAt),
    writeBytes(nonce),
  ]);
  const digest = sha256d(Buffer.concat([Buffer.from('PHX/poi/identity/v1'), preimage]));
  const proofPreimage = Buffer.concat([
    u64le(1),
    writeBytes(nodePubkey),
    writeBytes(operatorPubkey),
    writeBytes(walletPubkey),
    writeBytes(Buffer.from(walletAddress)),
    u64le(registeredAt),
    u64le(expiresAt),
    writeBytes(nonce),
  ]);
  const operatorDigest = sha256d(
    Buffer.concat([Buffer.from('PHX/poi/ownership/operator/v1'), proofPreimage]));
  const walletDigest = sha256d(
    Buffer.concat([Buffer.from('PHX/poi/ownership/wallet/v1'), proofPreimage]));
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
    ownership_operator_signature_hex:
      crypto.sign(null, operatorDigest, operatorKeys.privateKey).toString('hex'),
    ownership_wallet_signature_hex:
      crypto.sign(null, walletDigest, walletKeys.privateKey).toString('hex'),
  };
}

async function call(base, route, body) {
  const response = await fetch(`${base}${route}`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(body),
  });
  return {status: response.status, body: await response.json()};
}

async function main() {
  const rpcUrl = process.env.PHX_IDENTITY_TEST_RPC_URL;
  const rpcToken = process.env.PHX_IDENTITY_TEST_RPC_TOKEN;
  if (!rpcUrl || !rpcToken) throw new Error('live Core RPC URL and token are required');

  const tempDir = require('fs').mkdtempSync(path.join(os.tmpdir(), 'phx-pool-identity-live-'));
  const nowSeconds = Math.floor(Date.now() / 1000);
  const coin = {
    id: 1, name: 'PhantomX', symbol: 'PHX', enabled: true, primary: true,
    daemon_config: {rpc_protocol: 'phantomx', rpc_url: rpcUrl, rpc_user: 'pool', rpc_password: rpcToken},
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
    network: {protocol: 'phantomx', rpc_url: rpcUrl, rpc_user: 'pool', rpc_password: rpcToken, timeout: 5000},
    verification: {session_shared_secret: 'identity-live-test-session-secret'},
    metrics: {min_share_interval_seconds: 0},
    security_services: {enabled: true, require_policy_authority: true},
    _signed_anti_sybil_policy: {
      policy_id: 'identity-live-e2e', version: 1, issued_at: nowSeconds - 1,
      expires_at: nowSeconds + 3600, revoked: false,
      anti_sybil: {
        require_verified_identity_remote: true,
        require_full_signed_identity_remote: true,
        require_operator_wallet_proof: true,
        max_nodes_per_operator: 2,
        max_nodes_per_wallet: 2,
      },
    },
    _adminStore: store,
    _runtime: runtime,
  };

  db.init({database: {type: 'sqlite', path: path.join(tempDir, 'pool.db')}});
  const handler = createHandler(cfg, {
    rpc,
    clientAddressFor: () => '203.0.113.42',
    poiCertificateClient: {
      async ensureCertificate() {
        return {
          status: 'ok', certificate_hash: 'c'.repeat(64), result: 'valid',
          quorum_achieved: 1, quorum_required: 1, min_quorum: 1, reused: false,
        };
      },
    },
    poiBlockFinalizer: {async finalizeLatest() { return {status: 'not_finalized', reason: 'live identity test'}; }},
    poiBlockSync: {start: () => {}},
    payoutRunner: {start: () => {}},
  });
  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const handled = await handler(req, res, parsed);
    if (handled === false) {
      res.writeHead(404, {'Content-Type': 'application/json'});
      res.end('{}');
    }
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const identity = signedNodeIdentity();
    const workerId = `identity-live/${identity.wallet_address}.worker-1`;
    const registration = await call(base, '/api/poi/register', {
      protocol_version: 2,
      worker_id: workerId,
      operator_id: identity.operator_pubkey_hex,
      address: identity.wallet_address,
      node_identity: identity,
    });
    assert.strictEqual(registration.status, 200, JSON.stringify(registration.body));
    assert.deepStrictEqual(db.getPoiWorkerIdentityBinding(1, workerId), {
      ok: true, identity_pubkey_hex: identity.node_pubkey_hex,
    });

    const capacity = await call(base, '/api/poi/capacity', {
      protocol_version: 2, worker_id: workerId, node_identity: identity,
      capacity_bytes: '2 MiB', declared_mbps: 200,
    });
    assert.strictEqual(capacity.status, 200, JSON.stringify(capacity.body));

    const share = await call(base, '/api/poi/submit', {
      protocol_version: 2, worker_id: workerId, node_identity: identity,
      epoch: 1, units: 1, evidence_hash_hex: 'e'.repeat(64),
    });
    assert.strictEqual(share.status, 200, JSON.stringify(share.body));

    const otherIdentity = signedNodeIdentity();
    const mismatchedShare = await call(base, '/api/poi/submit', {
      protocol_version: 2, worker_id: workerId, node_identity: otherIdentity,
      epoch: 2, units: 1, evidence_hash_hex: 'f'.repeat(64),
    });
    assert.strictEqual(mismatchedShare.status, 403);
    assert.strictEqual(mismatchedShare.body.code, 'full_signed_identity_mismatch');
    console.log('PASS live Core-to-pool NodeIdentity registration, capacity, share, and mismatch rejection');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    require('fs').rmSync(tempDir, {recursive: true, force: true});
  }
}

main().then(() => {
  process.exit(0);
}).catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
