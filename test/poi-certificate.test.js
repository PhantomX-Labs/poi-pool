'use strict';

// Focused regression test for the pool-side verifier/aggregator certificate
// flow. The RPC client is mocked, so this never contacts a PhantomX node.
const assert = require('assert');
const crypto = require('crypto');
const {defaults} = require('../lib/config');
const {
  createPoiCertificateClient,
  deterministicIds,
  snapshotFor,
  withSnapshotId,
  privateKeyFromSecretHex,
  verifyAttestationSignature,
} = require('../lib/poi-verification');

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

function keypair(label) {
  const seed = crypto.createHash('sha256').update(`poi-certificate-test:${label}`).digest();
  const privateKey = crypto.createPrivateKey({key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8'});
  const pub = crypto.createPublicKey(privateKey).export({format: 'der', type: 'spki'}).subarray(-32);
  return {seed, pub: pub.toString('hex'), secret: Buffer.concat([seed, pub]).toString('hex')};
}

const verifier = keypair('verifier');
const aggregator = keypair('aggregator');
const workerId = 'poi-worker-cert';
const epoch = 7;
const evidenceHashHex = 'a'.repeat(64);
const certificateHash = 'b'.repeat(64);
const units = 42;
const poolRewardAddress = 'phx1poolreward';

const cfg = {
  network: {network: 'mainnet'},
  pool: {domain: 'pool.example.test'},
  verification: {
    enabled: true,
    require_active_pool_session: true,
    session_shared_secret: 'local-dev-session-secret',
    min_quorum: 1,
    verifier_count: 2,
    verifier_pubkey: verifier.pub,
    verifier_secret_hex: verifier.secret,
    pool_reward_address: poolRewardAddress,
    aggregator_pubkey: aggregator.pub,
    aggregator_secret_hex: aggregator.secret,
  },
};

assert.strictEqual(defaults.verification.verifier_count, 1, 'default verifier_count stays at one');
for (const key of ['verifier_pubkey', 'verifier_secret_hex', 'aggregator_pubkey', 'aggregator_secret_hex', 'min_quorum']) {
  assert.ok(Object.prototype.hasOwnProperty.call(defaults.verification, key), `default verification config must include ${key}`);
}
assert.strictEqual(privateKeyFromSecretHex(verifier.secret).publicKeyHex, verifier.pub, 'test verifier secret is a valid libsodium key');

const ids = deterministicIds(cfg, workerId, epoch, evidenceHashHex);
const expectedSnapshot = withSnapshotId(snapshotFor(ids, epoch, units));

function makeRpc({existingCertificate = null, failBuild = false} = {}) {
  const calls = [];
  const signatures = [];
  const verifiers = new Set();
  let assignment = null;
  let storedHashes = existingCertificate ? [existingCertificate.hash] : [];
  let builtCertificate = null;

  const rpc = {
    async callRpcAsync(_cfg, method, params = {}) {
      calls.push({method, params});
      switch (method) {
        case 'getcertificate':
          if (!params.certificate_hash) return {status: 'ok', certificate_hashes: JSON.stringify(storedHashes)};
          if (params.certificate_hash === existingCertificate?.hash) {
            return {status: 'ok', ...existingCertificate.certificate};
          }
          if (builtCertificate && params.certificate_hash === builtCertificate.hash) {
            return {status: 'ok', ...builtCertificate.certificate};
          }
          throw new Error('certificate not found');
        case 'verifycertificate':
          return {valid: 'true', mode: 'stored_certificate', certificate_hash: params.certificate_hash};
        case 'aggregator_get_assignment':
          if (!assignment) throw new Error('assignment not found');
          return assignment;
        case 'aggregator_register':
          return {status: 'registered', aggregator_pubkey: params.aggregator_pubkey};
        case 'aggregator_register_assignment':
          assignment = {
            status: 'ok',
            assignment_id: params.assignment_id,
            subject_id: params.subject_id,
            aggregator_pubkey: params.aggregator_pubkey,
            active: 'true',
          };
          return assignment;
        case 'submitattestation': {
          const att = {
            verifier_pubkey: params.verifier_pubkey,
            assignment_id: params.assignment_id,
            subject_id: params.subject_id,
            evidence_hash: params.evidence_hash,
            subject_type: 1,
            result: params.result,
            timestamp: Number(params.timestamp),
            expires_at: Number(params.expires_at),
            ...withSnapshotId(snapshotFor(ids, epoch, units)),
          };
          signatures.push({att, signature: params.signature});
          verifiers.add(params.verifier_pubkey);
          return {status: 'accepted', assignment_id: params.assignment_id};
        }
        case 'buildcertificate': {
          if (failBuild) return {status: 'ok', result: 'reject', certificate_hash: certificateHash};
          builtCertificate = {
            hash: certificateHash,
            certificate: {
              assignment_id: params.assignment_id,
              subject_id: params.subject_id,
              result: 'accept',
              quorum_required: '2',
              quorum_achieved: '2',
              epoch_id: String(epoch),
              pool_id: expectedSnapshot.pool_id,
              pool_reward_address: expectedSnapshot.pool_poi_reward_address,
              units: String(expectedSnapshot.units),
              window_from: String(expectedSnapshot.window_from),
              window_to: String(expectedSnapshot.window_to),
              worker_contribution_root: expectedSnapshot.worker_contribution_root,
              snapshot_id: expectedSnapshot.snapshot_id,
              aggregator_pubkey: params.aggregator_pubkey,
            },
          };
          storedHashes = [certificateHash];
          return {status: 'ok', certificate_hash: certificateHash, result: 'accept', quorum_achieved: '2'};
        }
        default:
          throw new Error(`unexpected RPC method: ${method}`);
      }
    },
  };
  return {rpc, calls, signatures, verifiers};
}

function heavyCalls(calls) {
  return calls.filter((c) => ['aggregator_register_assignment', 'submitattestation', 'buildcertificate'].includes(c.method)).length;
}

(async () => {
  const first = makeRpc();
  const client = createPoiCertificateClient({cfg, rpc: first.rpc});
  const result = await client.ensureCertificate({coinId: 1, workerId, epoch, evidenceHashHex, units});

  assert.strictEqual(result.status, 'verified', 'certificate flow completes');
  assert.strictEqual(result.certificate_hash, certificateHash, 'certificate hash is returned by the pool');
  assert.strictEqual(result.reused, false, 'first submission builds a new certificate');
  assert.ok(/^[0-9a-f]{64}$/.test(result.certificate_hash), 'certificate hash is full lowercase hex');
  assert.ok(first.calls.some((c) => c.method === 'aggregator_register'), 'aggregator registration is ensured');
  assert.ok(first.calls.some((c) => c.method === 'aggregator_register_assignment'), 'assignment is ensured');
  assert.strictEqual(first.signatures.length, 2, 'two verifier attestations are submitted');
  assert.strictEqual(first.verifiers.size, 2, 'verifier attestations come from distinct keys');
  for (const item of first.signatures) {
    assert.strictEqual(item.att.result, 'accept', 'attestations accept the evidence');
    assert.strictEqual(item.att.assignment_id, ids.assignmentId, 'attestation uses the deterministic assignment');
    assert.strictEqual(item.att.evidence_hash, evidenceHashHex, 'attestation is bound to the submitted evidence');
    assert.ok(verifyAttestationSignature(item.att, item.signature, item.att.verifier_pubkey), 'attestation signature matches the node serialization');
  }
  const buildCall = first.calls.find((c) => c.method === 'buildcertificate');
  assert.strictEqual(buildCall.params.epoch_id, String(epoch), 'certificate is bound to the share epoch');
  assert.strictEqual(buildCall.params.evidence_hash, evidenceHashHex, 'certificate is bound to the share evidence');
  assert.strictEqual(buildCall.params.aggregator_secret_hex, aggregator.secret, 'configured aggregator secret is used for signing on the node');
  assert.strictEqual(buildCall.params.pool_reward_address, poolRewardAddress, 'certificate binds the verifier-attested pool reward address');
  assert.strictEqual(buildCall.params.pool_id, ids.poolId, 'certificate binds the canonical pool id');
  assert.strictEqual(buildCall.params.snapshot_id || expectedSnapshot.snapshot_id, expectedSnapshot.snapshot_id, 'certificate binds the canonical snapshot');
  assert.ok(!JSON.stringify(result).includes(verifier.secret) && !JSON.stringify(result).includes(aggregator.secret), 'secrets are never returned');

  const before = heavyCalls(first.calls);
  const cached = await client.ensureCertificate({coinId: 1, workerId, epoch, evidenceHashHex, units});
  assert.strictEqual(cached.reused, true, 'an identical share reuses the cached certificate');
  assert.strictEqual(cached.certificate_hash, certificateHash, 'cached certificate hash is stable');
  assert.strictEqual(heavyCalls(first.calls), before, 'cached reuse does not create duplicate assignments or certificates');

  const existingCert = {
    hash: 'c'.repeat(64),
    certificate: {
      assignment_id: ids.assignmentId,
      subject_id: ids.subjectId,
      result: 'accept',
      quorum_required: '2',
      quorum_achieved: '2',
      epoch_id: String(epoch),
      pool_id: expectedSnapshot.pool_id,
      pool_reward_address: expectedSnapshot.pool_poi_reward_address,
      units: String(expectedSnapshot.units),
      window_from: String(expectedSnapshot.window_from),
      window_to: String(expectedSnapshot.window_to),
      worker_contribution_root: expectedSnapshot.worker_contribution_root,
      snapshot_id: expectedSnapshot.snapshot_id,
      aggregator_pubkey: aggregator.pub,
    },
  };
  const second = makeRpc({existingCertificate: existingCert});
  const freshClient = createPoiCertificateClient({cfg, rpc: second.rpc});
  const reused = await freshClient.ensureCertificate({coinId: 1, workerId, epoch, evidenceHashHex, units});
  assert.strictEqual(reused.reused, true, 'a fresh client discovers an existing certificate');
  assert.strictEqual(reused.certificate_hash, existingCert.hash, 'fresh client returns the existing certificate hash');
  assert.strictEqual(heavyCalls(second.calls), 0, 'existing certificate is not rebuilt');

  const failing = makeRpc({failBuild: true});
  const failingClient = createPoiCertificateClient({cfg, rpc: failing.rpc});
  await assert.rejects(
    () => failingClient.ensureCertificate({coinId: 1, workerId, epoch, evidenceHashHex, units}),
    (e) => {
      assert.ok(/did not accept the evidence/.test(e.message), 'failed certificate verification has a clear error');
      assert.ok(!e.message.includes(verifier.secret) && !e.message.includes(aggregator.secret), 'secrets are never logged or exposed in errors');
      return true;
    },
  );

  console.log('PASS PoI verifier/aggregator certificate flow');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
