'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const security = require('../lib/security-services');

function privateKeyFromSeed(seed) {
  const prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
  return crypto.createPrivateKey({key: Buffer.concat([prefix, seed]), format: 'der', type: 'pkcs8'});
}

function publicKeyHex(privateKey) {
  return crypto.createPublicKey(privateKey).export({format:'der', type:'spki'}).subarray(-32).toString('hex');
}

// Local HTTP server so the client is exercised over its real transport, with
// the exact envelopes the Rust security services emit.
function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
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

function makeMtlsCertificates() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phx-security-mtls-'));
  const runOpenSsl = (args) => {
    const result = spawnSync('openssl', args, {cwd: dir, encoding: 'utf8'});
    assert.strictEqual(result.status, 0, result.stderr || 'openssl failed');
  };
  runOpenSsl([
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', 'ca.key', '-out', 'ca.pem', '-sha256', '-days', '1',
    '-subj', '/CN=PhantomX-Test-CA',
  ]);
  fs.writeFileSync(path.join(dir, 'server.ext'), [
    'basicConstraints=critical,CA:FALSE',
    'keyUsage=critical,digitalSignature,keyEncipherment',
    'extendedKeyUsage=serverAuth',
    'subjectAltName=IP:127.0.0.1',
    '',
  ].join('\n'));
  runOpenSsl([
    'req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key',
    '-out', 'server.csr', '-subj', '/CN=127.0.0.1',
  ]);
  runOpenSsl([
    'x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
    '-CAcreateserial', '-out', 'server.pem', '-days', '1', '-sha256',
    '-extfile', 'server.ext',
  ]);
  fs.writeFileSync(path.join(dir, 'client.ext'), [
    'basicConstraints=critical,CA:FALSE',
    'keyUsage=critical,digitalSignature,keyEncipherment',
    'extendedKeyUsage=clientAuth',
    '',
  ].join('\n'));
  runOpenSsl([
    'req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'client.key',
    '-out', 'client.csr', '-subj', '/CN=poi-pool-test-client',
  ]);
  runOpenSsl([
    'x509', '-req', '-in', 'client.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
    '-CAcreateserial', '-out', 'client.pem', '-days', '1', '-sha256',
    '-extfile', 'client.ext',
  ]);
  return dir;
}

function startMtlsServer(handler, certDir) {
  return new Promise((resolve) => {
    const server = https.createServer({
      key: fs.readFileSync(path.join(certDir, 'server.key')),
      cert: fs.readFileSync(path.join(certDir, 'server.pem')),
      ca: fs.readFileSync(path.join(certDir, 'ca.pem')),
      requestCert: true,
      rejectUnauthorized: true,
    }, (req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        let parsed = null;
        try { parsed = body ? JSON.parse(body) : null; } catch (_) {}
        handler(req, res, parsed);
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({
      base: `https://127.0.0.1:${server.address().port}`,
      close: () => new Promise((done) => server.close(done)),
    }));
  });
}

function sendJson(res, body) {
  const text = JSON.stringify(body);
  res.writeHead(200, {'content-type': 'application/json', 'content-length': Buffer.byteLength(text)});
  res.end(text);
}

const seed = Buffer.alloc(32, 7);
const sk = privateKeyFromSeed(seed);
const pk = publicKeyHex(sk);
const nowSeconds = Math.floor(Date.now() / 1000);
const policy = {
  policy_id: 'anti-sybil-main',
  version: 3,
  issued_at: nowSeconds - 60,
  expires_at: nowSeconds + 3600,
  issuer: 'policy-authority',
  anti_sybil: {
    require_verified_identity_remote: true,
    max_nodes_per_operator: 5,
    max_nodes_per_wallet: 1,
    max_nodes_per_endpoint_prefix: 2,
  },
  revoked: false,
};
function signedEnvelope(document) {
  const hash = security.canonicalPolicyHash(document);
  return {
    algorithm: 'ed25519',
    public_key_hex: pk,
    canonical_hash: hash,
    signature_hex: crypto.sign(null, Buffer.from(hash, 'utf8'), sk).toString('hex'),
    policy: document,
  };
}
const envelope = signedEnvelope(policy);

async function main() {
  assert.throws(() => security.tlsRequestOptions({
    security_services: {ca_file: '/unused/ca.pem'},
  }, 'http://127.0.0.1:8788'), /must use https/);
  assert.deepStrictEqual(security.verifyPolicyEnvelope(envelope, pk), policy);
  assert.throws(() => security.verifyPolicyEnvelope({...envelope, canonical_hash: '0'.repeat(64)}, pk), /canonical hash mismatch/);
  assert.throws(() => security.verifyPolicyEnvelope(envelope, '0'.repeat(64)), /not trusted/);
  assert.throws(() => security.verifyPolicyEnvelope(signedEnvelope({
    ...policy, expires_at: nowSeconds - 1,
  }), pk), /expired/);
  assert.throws(() => security.verifyPolicyEnvelope(signedEnvelope({
    ...policy, issued_at: nowSeconds + 10,
  }), pk), /not yet valid/);
  assert.throws(() => security.verifyPolicyEnvelope(signedEnvelope({
    ...policy, anti_sybil: {...policy.anti_sybil, max_nodes_per_wallet: 0},
  }), pk), /positive integer/);

  // Response envelope compatibility: legacy pool shape and Rust service shape.
  assert.deepStrictEqual(security.unwrapServiceResponse({ok: true, result: {a: 1}}, 'legacy'), {a: 1});
  assert.deepStrictEqual(security.unwrapServiceResponse({status: 'ok', data: {a: 1}, error: null}, 'rust'), {a: 1});
  assert.deepStrictEqual(security.unwrapServiceResponse({status: 'ok', data: null, error: null}, 'rust'), null);
  assert.throws(() => security.unwrapServiceResponse({status: 'error', data: null, error: {code: 'BAD_HASH', message: 'mismatch'}}, 'rust'), /BAD_HASH: mismatch/);
  assert.throws(() => security.unwrapServiceResponse({ok: false, error: {code: 'ROLLBACK_REJECTED'}}, 'legacy'), /ROLLBACK_REJECTED/);
  assert.throws(() => security.unwrapServiceResponse('not json', 'rust'), /invalid JSON/);

  // fetchSignedPolicy accepts the Rust envelope and verifies the signature.
  const policyServer = await startServer((req, res) => {
    if (req.url === '/v1/policy/latest') {
      return sendJson(res, {status: 'ok', data: envelope, error: null});
    }
    sendJson(res, {status: 'error', data: null, error: {code: 'NOT_FOUND', message: 'no policy'}});
  });
  const policyCfg = {
    security_services: {
      enabled: true,
      policy_authority_url: policyServer.base,
      policy_trusted_pubkey_hex: pk,
      timeout_ms: 1000,
    },
  };
  assert.deepStrictEqual(await security.fetchSignedPolicy(policyCfg), policy);
  await policyServer.close();

  const certDir = makeMtlsCertificates();
  let mtlsServer;
  try {
    mtlsServer = await startMtlsServer((req, res) => {
      sendJson(res, {status: 'ok', data: envelope, error: null});
    }, certDir);
    const mtlsCfg = {
      security_services: {
        enabled: true,
        require_mtls: true,
        policy_authority_url: mtlsServer.base,
        policy_trusted_pubkey_hex: pk,
        ca_file: path.join(certDir, 'ca.pem'),
        client_cert_file: path.join(certDir, 'client.pem'),
        client_key_file: path.join(certDir, 'client.key'),
        timeout_ms: 1000,
      },
    };
    assert.deepStrictEqual(await security.fetchSignedPolicy(mtlsCfg), policy);
    await assert.rejects(security.fetchSignedPolicy({
      security_services: {...mtlsCfg.security_services, client_cert_file: '', client_key_file: ''},
    }), /mTLS requires security_services/);
    await assert.rejects(security.fetchSignedPolicy({
      security_services: {
        ...mtlsCfg.security_services,
        require_mtls: false,
        client_cert_file: '',
        client_key_file: '',
      },
    }), /certificate|TLS|ECONNRESET|socket|alert/i);
  } finally {
    if (mtlsServer) await mtlsServer.close();
    fs.rmSync(certDir, {recursive: true, force: true});
  }

  // Empty service state must fail closed instead of returning a fake policy.
  const emptyServer = await startServer((req, res) => sendJson(res, {status: 'ok', data: null, error: null}));
  await assert.rejects(
    security.fetchSignedPolicy({security_services: {enabled: true, policy_authority_url: emptyServer.base, policy_trusted_pubkey_hex: pk, timeout_ms: 1000}}),
    /no published policy/,
  );
  await emptyServer.close();

  // verifyStake forwards the request and fails closed until a backend is authoritative.
  let stakeMode = 'blocked';
  let stakeBody = null;
  const stakeServer = await startServer((req, res, body) => {
    stakeBody = body;
    if (stakeMode === 'blocked') {
      return sendJson(res, {status: 'ok', data: {
        decision: 'BLOCKED_BY_EXTERNAL_DEPENDENCY',
        authoritative: false,
        reason: 'No authoritative stake backend configured.',
      }, error: null});
    }
    sendJson(res, {status: 'ok', data: {decision: 'VALID', authoritative: true, reason: 'ok'}, error: null});
  });
  const stakeCfg = {security_services: {enabled: true, stake_verifier_url: stakeServer.base, timeout_ms: 1000}};
  const stakeRequest = {
    node_key: 'n1', owner: 'o1', asset: 'PHX', amount_atoms: 100,
    tx_ref: 'tx1', locked_until: 200, expires_at: 300, required_min_atoms: 1,
  };
  await assert.rejects(security.verifyStake(stakeCfg, stakeRequest), /fail-closed/);
  assert.deepStrictEqual(stakeBody, stakeRequest);
  stakeMode = 'valid';
  assert.strictEqual((await security.verifyStake(stakeCfg, stakeRequest)).decision, 'VALID');
  await stakeServer.close();

  // appendAudit unwraps accepted responses and surfaces service errors.
  let auditMode = 'ok';
  const auditServer = await startServer((req, res) => {
    if (auditMode === 'ok') {
      return sendJson(res, {status: 'ok', data: {accepted: true, seq: 1, event_hash: 'h', message: 'appended'}, error: null});
    }
    sendJson(res, {status: 'error', data: null, error: {code: 'BAD_HASH', message: 'event_hash mismatch'}});
  });
  const auditCfg = {security_services: {enabled: true, audit_sink_url: auditServer.base, timeout_ms: 1000}};
  assert.strictEqual((await security.appendAudit(auditCfg, {seq: 1})).accepted, true);
  auditMode = 'error';
  await assert.rejects(security.appendAudit(auditCfg, {seq: 2}), /BAD_HASH/);
  await auditServer.close();

  // A real connection failure still rejects.
  await assert.rejects(security.verifyStake(
    {security_services: {enabled: true, stake_verifier_url: 'http://127.0.0.1:1', timeout_ms: 100}},
    stakeRequest,
  ), /ECONNREFUSED|stake/);

  console.log('security-services.test.js: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
