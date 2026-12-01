'use strict';

// Pool-side verifier/aggregator flow for PhantomX PoI sessions.
//
// The node's AggregationEngine accepts Ed25519 attestations over its own
// domain-separated, length-prefixed serialization, then builds and stores a
// signed certificate. This module mirrors that contract so POST /api/poi/submit
// can return a certificate_hash that poi_session_heartbeat will accept.
const crypto = require('crypto');
const rpcModule = require('./rpc');

const ATTESTATION_DOMAIN = 'PHX/verifier/attest/v1';
const ASSIGNMENT_DOMAIN = 'PHX/pool/assignment/v1';
const SUBJECT_DOMAIN = 'PHX/pool/subject/v1';
const POOL_ID_DOMAIN = 'PHX/pool/id/v1';
const CONTRIBUTION_ROOT_DOMAIN = 'PHX/pool/contribution-root/v1';
const DERIVED_VERIFIER_DOMAIN = 'PHX/pool/derived-verifier/v1';
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const SECRET_CONFIG_KEYS = ['session_shared_secret', 'verifier_secret_hex', 'aggregator_secret_hex', 'admin_token'];

function hexBuffer(value, bytes, label) {
  const hex = String(value == null ? '' : value).trim().toLowerCase();
  if (!new RegExp(`^[0-9a-f]{${bytes * 2}}$`).test(hex)) {
    throw new Error(`${label} must be ${bytes * 2} hex chars`);
  }
  return Buffer.from(hex, 'hex');
}

function sha256(...parts) {
  return crypto.createHash('sha256').update(Buffer.concat(parts.map((p) => Buffer.isBuffer(p) ? p : Buffer.from(String(p), 'utf8')))).digest();
}

function sha256d(data) {
  return sha256(sha256(data));
}

function u64le(value) {
  const n = BigInt(value);
  if (n < 0n || n > 0xffffffffffffffffn) throw new Error('u64 value out of range');
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(n, 0);
  return out;
}

function lengthPrefixed(bytes) {
  return Buffer.concat([u64le(bytes.length), bytes]);
}

// Mirrors phantomx::aggregator::serialize_attestation. Kept for diagnostics;
// I4 signatures are over the canonical snapshot below, not this encoding.
function serializeAttestation(att) {
  return Buffer.concat([
    lengthPrefixed(hexBuffer(att.verifier_pubkey, 32, 'verifier_pubkey')),
    lengthPrefixed(hexBuffer(att.assignment_id, 32, 'assignment_id')),
    lengthPrefixed(hexBuffer(att.subject_id, 32, 'subject_id')),
    lengthPrefixed(hexBuffer(att.evidence_hash, 32, 'evidence_hash')),
    Buffer.from([Number(att.subject_type == null ? 1 : att.subject_type), att.result === 'reject' ? 0 : 1]),
    u64le(att.timestamp),
    u64le(att.expires_at),
    u64le(att.epoch_id || 0),
    lengthPrefixed(Buffer.from(String(att.pool_id || ''), 'utf8')),
    lengthPrefixed(Buffer.from(String(att.pool_poi_reward_address || ''), 'utf8')),
    u64le(att.units || 0),
    u64le(att.window_from || 0),
    u64le(att.window_to || 0),
    lengthPrefixed(Buffer.from(String(att.worker_contribution_root || ''), 'utf8')),
    lengthPrefixed(hexBuffer(att.snapshot_id || '0'.repeat(64), 32, 'snapshot_id')),
  ]);
}

// Jansson JSON_SORT_KEYS | JSON_COMPACT ordering used by Core.
function canonicalSnapshotJson(s) {
  return `{` +
    `"epoch":${Number(s.epoch_id || s.epoch || 0)},` +
    `"pool_id":${JSON.stringify(String(s.pool_id || ''))},` +
    `"pool_poi_reward_address":${JSON.stringify(String(s.pool_poi_reward_address || ''))},` +
    `"units":${Number(s.units || 0)},` +
    `"window":{"from":${Number(s.window_from || 0)},"to":${Number(s.window_to || 0)}},` +
    `"worker_contribution_root":${JSON.stringify(String(s.worker_contribution_root || ''))}` +
    `}`;
}

function snapshotId(s) {
  return sha256d(Buffer.from(canonicalSnapshotJson(s), 'utf8')).toString('hex');
}

function attestationHash(att) {
  const sid = att.snapshot_id || snapshotId(att);
  const material = `${ATTESTATION_DOMAIN}|${Number(att.epoch_id || 0)}|${sid}|${canonicalSnapshotJson(att)}`;
  return sha256d(Buffer.from(material, 'utf8'));
}

function privateKeyFromSeed(seed) {
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const publicKey = crypto.createPublicKey(privateKey).export({format: 'der', type: 'spki'}).subarray(-32);
  return {privateKey, publicKeyHex: publicKey.toString('hex'), publicKeyBytes: publicKey};
}

function privateKeyFromSecretHex(secretHex, label = 'verifier_secret_hex') {
  const raw = hexBuffer(secretHex, 64, label);
  const seed = raw.subarray(0, 32);
  const statedPublic = raw.subarray(32);
  const derived = privateKeyFromSeed(seed);
  if (!derived.publicKeyBytes.equals(statedPublic)) {
    throw new Error(`${label} does not contain the matching Ed25519 public key suffix`);
  }
  return {...derived, seed};
}

function publicKeyFromHex(publicKeyHex, label = 'verifier_pubkey') {
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, hexBuffer(publicKeyHex, 32, label)]),
    format: 'der',
    type: 'spki',
  });
}

function signAttestation(att, secretHex) {
  const {privateKey} = privateKeyFromSecretHex(secretHex);
  return crypto.sign(null, attestationHash(att), privateKey).toString('hex');
}

function verifyAttestationSignature(att, signatureHex, verifierPubkeyHex) {
  try {
    return crypto.verify(null, attestationHash(att), publicKeyFromHex(verifierPubkeyHex), hexBuffer(signatureHex, 64, 'signature'));
  } catch (_) {
    return false;
  }
}

function truthy(value) {
  return value === true || value === 'true' || Number(value) === 1;
}

function redactSecrets(cfg, message) {
  let text = String(message == null ? '' : message);
  const v = (cfg && cfg.verification) || {};
  for (const key of SECRET_CONFIG_KEYS) {
    const secret = v[key];
    if (secret) text = text.split(String(secret)).join('[redacted]');
  }
  const envAdminToken = process.env.PHANTOMX_ADMIN_TOKEN;
  if (envAdminToken) text = text.split(String(envAdminToken)).join('[redacted]');
  return text;
}

// PhantomX Core requires admin/operator role for aggregator and certificate
// writes. The pool's RPC credentials prove node access, but the role token is
// carried in named params. Keep this contract in sync with Core's
// rpc_role_allowed() checks so the coordinator can build real certificates.
const ADMIN_RPC_METHODS = new Set([
  'aggregator_register',
  'aggregator_register_assignment',
  'submitattestation',
  'buildcertificate',
]);

async function rpcCall(rpc, cfg, method, params) {
  let callParams = params;
  if (ADMIN_RPC_METHODS.has(method)) {
    const provided = params && Object.prototype.hasOwnProperty.call(params, 'admin_token')
      ? params.admin_token
      : '';
    if (!String(provided || '').trim()) {
      const token = String(
        (cfg && cfg.verification && cfg.verification.admin_token) ||
        process.env.PHANTOMX_ADMIN_TOKEN || ''
      ).trim();
      if (token) callParams = {...(params || {}), admin_token: token};
    }
  }
  try {
    return await rpc.callRpcAsync(cfg, method, callParams);
  } catch (e) {
    throw new Error(`RPC ${method} failed: ${redactSecrets(cfg, e && e.message ? e.message : String(e))}`);
  }
}

function isNotFound(message) {
  return /not found/i.test(String(message || ''));
}

function isAlreadyExists(message) {
  return /already (registered|exists)/i.test(String(message || ''));
}

function isDuplicateAttestation(message) {
  return /duplicate verifier attestation/i.test(String(message || ''));
}

function isAntiSybilRejected(message) {
  return /anti_sybil_rejected|operator_cap|endpoint_diversity|wallet_cap|endpoint_window_cap|suspended|quarantined/i.test(String(message || ''));
}

function parsedCertificateHashes(value) {
  if (Array.isArray(value)) return value.filter((h) => typeof h === 'string');
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.filter((h) => typeof h === 'string');
  } catch (_) {}
  return value.split(',')
    .map((h) => h.trim().replace(/^"|"$/g, ''))
    .filter((h) => h);
}

function poolDomain(cfg) {
  const p = (cfg && cfg.pool) || {};
  const n = (cfg && cfg.network) || {};
  return String(p.domain || p.public_host || p.name || n.pool_domain || 'phantomx-pool').trim();
}

function poolId(cfg) {
  return sha256d(Buffer.from(`${POOL_ID_DOMAIN}|${poolDomain(cfg)}`, 'utf8')).subarray(0, 8).toString('hex');
}

function poolRewardAddress(cfg) {
  const sources = [
    cfg && cfg.verification && cfg.verification.pool_reward_address,
    cfg && cfg.rewards && cfg.rewards.pool_reward_address,
    cfg && cfg.network && cfg.network.pool_reward_address,
    cfg && cfg.pool && cfg.pool.reward_address,
  ];
  for (const value of sources) {
    const address = String(value == null ? '' : value).trim();
    if (address) return address;
  }
  throw new Error('verification.pool_reward_address is required for verifier-attested pool production');
}

function snapshotFor(ids, epoch, units) {
  const e = Number(epoch);
  return {
    epoch_id: e,
    pool_id: ids.poolId,
    pool_poi_reward_address: ids.poolRewardAddress,
    units: Number(units) || 0,
    window_from: Math.max(0, e - 1) * 60,
    window_to: e * 60,
    worker_contribution_root: ids.workerContributionRoot,
    snapshot_id: '',
  };
}

function withSnapshotId(snapshot) {
  return {...snapshot, snapshot_id: snapshotId(snapshot)};
}

function certificateParams(cfg, ids, epoch, units) {
  const v = cfg.verification || {};
  const snapshot = withSnapshotId(snapshotFor(ids, epoch, units));
  return {
    assignment_id: ids.assignmentId,
    subject_id: ids.subjectId,
    evidence_hash: ids.evidenceHash,
    aggregator_pubkey: String(v.aggregator_pubkey || '').trim().toLowerCase(),
    aggregator_secret_hex: String(v.aggregator_secret_hex || '').trim().toLowerCase(),
    epoch_id: String(epoch),
    network_id: String((cfg.network && (cfg.network.network_id || cfg.network.network)) || 'mainnet'),
    pool_reward_address: snapshot.pool_poi_reward_address,
    pool_id: snapshot.pool_id,
    units: String(snapshot.units),
    window_from: String(snapshot.window_from),
    window_to: String(snapshot.window_to),
    worker_contribution_root: snapshot.worker_contribution_root,
  };
}

function verifierKeys(cfg) {
  const v = cfg.verification || {};
  const count = Math.max(1, Number(v.verifier_count) || 1);
  const primary = privateKeyFromSecretHex(v.verifier_secret_hex);
  if (v.verifier_pubkey) {
    const configured = hexBuffer(v.verifier_pubkey, 32, 'verifier_pubkey').toString('hex');
    if (configured !== primary.publicKeyHex) {
      throw new Error('verification.verifier_pubkey does not match verification.verifier_secret_hex');
    }
  }
  const keys = [{pubkey: primary.publicKeyHex, secretHex: String(v.verifier_secret_hex).trim().toLowerCase(), seed: primary.seed}];
  for (let i = 1; i < count; i++) {
    const seed = sha256(primary.seed, Buffer.from(`${DERIVED_VERIFIER_DOMAIN}/${i}`, 'utf8'));
    const derived = privateKeyFromSeed(seed);
    keys.push({
      pubkey: derived.publicKeyHex,
      secretHex: Buffer.concat([seed, Buffer.from(derived.publicKeyHex, 'hex')]).toString('hex'),
      seed,
    });
  }
  const seen = new Set();
  for (const key of keys) {
    if (seen.has(key.pubkey)) throw new Error('derived verifier keys must be distinct');
    seen.add(key.pubkey);
  }
  return keys;
}

function deterministicIds(cfg, workerId, epoch, evidenceHashHex) {
  const networkId = String((cfg.network && (cfg.network.network_id || cfg.network.network)) || 'mainnet');
  const evidenceHash = hexBuffer(evidenceHashHex, 32, 'evidence_hash_hex').toString('hex');
  const worker = String(workerId || '').trim();
  if (!worker) throw new Error('worker_id required for certificate verification');
  const id = poolId(cfg);
  return {
    networkId,
    evidenceHash,
    poolId: id,
    poolRewardAddress: poolRewardAddress(cfg),
    assignmentId: sha256(`${ASSIGNMENT_DOMAIN}|${networkId}|${id}|${worker}|${Number(epoch)}|${evidenceHash}`).toString('hex'),
    subjectId: sha256(`${SUBJECT_DOMAIN}|${evidenceHash}`).toString('hex'),
    workerContributionRoot: sha256d(Buffer.from(
      `${CONTRIBUTION_ROOT_DOMAIN}|${id}|${Number(epoch)}|${worker}|${evidenceHash}`, 'utf8')).toString('hex'),
  };
}

async function storedCertificate(cfg, rpc, ids, requiredQuorum, epoch, units) {
  const listed = await rpcCall(rpc, cfg, 'getcertificate', {});
  const hashes = parsedCertificateHashes(listed && (listed.certificate_hashes || listed.certificates));
  for (const value of hashes) {
    let hash;
    try { hash = hexBuffer(value, 32, 'certificate_hash').toString('hex'); } catch (_) { continue; }
    let cert;
    try { cert = await rpcCall(rpc, cfg, 'getcertificate', {certificate_hash: hash}); } catch (e) {
      if (isNotFound(e.message)) continue;
      throw e;
    }
    if (!cert || cert.assignment_id !== ids.assignmentId || cert.subject_id !== ids.subjectId) continue;
    if (cert.result !== 'accept' || Number(cert.quorum_achieved) < requiredQuorum) continue;
    const expected = withSnapshotId(snapshotFor(ids, epoch, units));
    if (String(cert.epoch_id || '') !== String(expected.epoch_id) ||
        cert.pool_id !== expected.pool_id ||
        cert.pool_reward_address !== expected.pool_poi_reward_address ||
        Number(cert.units || 0) !== expected.units ||
        Number(cert.window_from || 0) !== expected.window_from ||
        Number(cert.window_to || 0) !== expected.window_to ||
        cert.worker_contribution_root !== expected.worker_contribution_root ||
        cert.snapshot_id !== expected.snapshot_id) continue;
    const check = await rpcCall(rpc, cfg, 'verifycertificate', {certificate_hash: hash});
    if (!truthy(check && check.valid)) continue;
    return {
      certificate_hash: hash,
      result: 'accept',
      quorum_achieved: Number(cert.quorum_achieved),
      quorum_required: Number(cert.quorum_required) || requiredQuorum,
    };
  }
  return null;
}

async function ensureAssignment(cfg, rpc, ids, keys) {
  const getAssignment = async () => {
    try {
      return await rpcCall(rpc, cfg, 'aggregator_get_assignment', {assignment_id: ids.assignmentId});
    } catch (e) {
      if (isNotFound(e.message)) return null;
      throw e;
    }
  };

  let assignment = await getAssignment();
  if (!assignment) {
    const v = cfg.verification || {};
    try {
      await rpcCall(rpc, cfg, 'aggregator_register', {
        aggregator_pubkey: String(v.aggregator_pubkey || '').trim().toLowerCase(),
        operator_pubkey: keys[0].pubkey,
        endpoint: '',
      });
    } catch (e) {
      if (!isAlreadyExists(e.message)) throw e;
    }
    try {
      await rpcCall(rpc, cfg, 'aggregator_register_assignment', {
        assignment_id: ids.assignmentId,
        subject_id: ids.subjectId,
        aggregator_pubkey: String(v.aggregator_pubkey || '').trim().toLowerCase(),
      });
    } catch (e) {
      if (!isAlreadyExists(e.message)) throw e;
    }
    assignment = await getAssignment();
  }
  if (!assignment) throw new Error('aggregator assignment could not be created');
  if (assignment.subject_id && assignment.subject_id !== ids.subjectId) {
    throw new Error('aggregator assignment subject mismatch');
  }
  if (assignment.aggregator_pubkey && assignment.aggregator_pubkey !== String(cfg.verification.aggregator_pubkey).trim().toLowerCase()) {
    throw new Error('aggregator assignment owner mismatch');
  }
  return assignment;
}

async function submitAttestations(cfg, rpc, ids, keys, epoch, units) {
  const now = Math.floor(Date.now() / 1000);
  const seen = [];
  for (const key of keys) {
    const att = {
      verifier_pubkey: key.pubkey,
      assignment_id: ids.assignmentId,
      subject_id: ids.subjectId,
      evidence_hash: ids.evidenceHash,
      subject_type: 1,
      result: 'accept',
      timestamp: now,
      expires_at: now + 3600,
      ...withSnapshotId(snapshotFor(ids, epoch, units)),
    };
    const signature = signAttestation(att, key.secretHex);
    try {
      await rpcCall(rpc, cfg, 'submitattestation', {
        verifier_pubkey: att.verifier_pubkey,
        assignment_id: att.assignment_id,
        subject_id: att.subject_id,
        evidence_hash: att.evidence_hash,
        signature,
        result: att.result,
        timestamp: String(att.timestamp),
        expires_at: String(att.expires_at),
        epoch_id: String(epoch),
        network_id: ids.networkId,
        pool_reward_address: att.pool_poi_reward_address,
        pool_id: att.pool_id,
        units: String(att.units),
        window_from: String(att.window_from),
        window_to: String(att.window_to),
        worker_contribution_root: att.worker_contribution_root,
      });
    } catch (e) {
      if (!isDuplicateAttestation(e.message)) throw e;
    }
    seen.push(att.verifier_pubkey);
  }
  return seen;
}

async function buildCertificate(cfg, rpc, ids, keys, epoch, requiredQuorum, units) {
  await ensureAssignment(cfg, rpc, ids, keys);
  await submitAttestations(cfg, rpc, ids, keys, epoch, units);
  const built = await rpcCall(rpc, cfg, 'buildcertificate', certificateParams(cfg, ids, epoch, units));
  if (!built || built.status !== 'ok' || built.result !== 'accept') {
    throw new Error(`aggregator certificate build did not accept the evidence (result=${built && built.result ? built.result : 'unknown'})`);
  }
  const certificateHash = hexBuffer(built.certificate_hash, 32, 'certificate_hash').toString('hex');
  const check = await rpcCall(rpc, cfg, 'verifycertificate', {certificate_hash: certificateHash});
  if (!truthy(check && check.valid)) throw new Error('aggregator certificate failed node verification');
  const cert = await rpcCall(rpc, cfg, 'getcertificate', {certificate_hash: certificateHash});
  const expected = withSnapshotId(snapshotFor(ids, epoch, units));
  if (!cert || cert.result !== 'accept' || cert.assignment_id !== ids.assignmentId || cert.subject_id !== ids.subjectId ||
      cert.pool_id !== expected.pool_id ||
      cert.pool_reward_address !== expected.pool_poi_reward_address ||
      cert.snapshot_id !== expected.snapshot_id ||
      cert.worker_contribution_root !== expected.worker_contribution_root) {
    throw new Error('aggregator certificate does not match the submitted evidence');
  }
  if (Number(cert.quorum_achieved) < requiredQuorum) throw new Error('aggregator certificate quorum is below the required minimum');
  return {
    certificate_hash: certificateHash,
    result: 'accept',
    quorum_achieved: Number(cert.quorum_achieved),
    quorum_required: Number(cert.quorum_required) || requiredQuorum,
  };
}

/**
 * Creates an idempotent certificate helper. `rpc` is injectable so focused
 * tests can run the full flow without contacting a PhantomX node.
 */
function createPoiCertificateClient({cfg, rpc = rpcModule, cache = new Map()} = {}) {
  async function ensureCertificate({workerId, epoch, evidenceHashHex, coinId, units} = {}) {
    const v = (cfg && cfg.verification) || {};
    if (v.enabled === false) {
      return {status: 'disabled', certificate_hash: null, required: false, reused: false};
    }
    const minQuorum = Math.max(1, Number(v.min_quorum) || 1);
    // Core enforces the height-dependent quorum: one bootstrap verifier below
    // 8000, two distinct eligible verifiers from 8000. The pool only needs to
    // supply at least its configured minimum.
    const requiredQuorum = minQuorum;
    const keys = verifierKeys(cfg);
    if (keys.length < requiredQuorum) {
      throw new Error(`verification.verifier_count must be at least ${requiredQuorum} for the configured verifier quorum`);
    }
    const ids = deterministicIds(cfg, workerId, epoch, evidenceHashHex);
    const cacheKey = `${coinId == null ? '' : coinId}|${ids.networkId}|${ids.assignmentId}`;

    const cached = cache.get(cacheKey);
    if (cached) {
      try {
        const check = await rpcCall(rpc, cfg, 'verifycertificate', {certificate_hash: cached.certificate_hash});
        if (truthy(check && check.valid)) {
          return {...cached, pool_reward_address: ids.poolRewardAddress, status: 'verified', reused: true, min_quorum: minQuorum, required_quorum: requiredQuorum};
        }
      } catch (_) {}
      cache.delete(cacheKey);
    }

    const existing = await storedCertificate(cfg, rpc, ids, requiredQuorum, epoch, units);
    if (existing) {
      const result = {...existing, pool_reward_address: ids.poolRewardAddress, status: 'verified', reused: true, min_quorum: minQuorum, required_quorum: requiredQuorum};
      cache.set(cacheKey, result);
      return result;
    }

    const result = {...await buildCertificate(cfg, rpc, ids, keys, epoch, requiredQuorum, units), pool_reward_address: ids.poolRewardAddress, status: 'verified', reused: false, min_quorum: minQuorum, required_quorum: requiredQuorum};
    cache.set(cacheKey, result);
    return result;
  }

  return {ensureCertificate};
}

module.exports = {
  createPoiCertificateClient,
  serializeAttestation,
  attestationHash,
  signAttestation,
  verifyAttestationSignature,
  privateKeyFromSecretHex,
  deterministicIds,
  canonicalSnapshotJson,
  snapshotId,
  snapshotFor,
  withSnapshotId,
  verifierKeys,
  rpcCall,
  redactSecrets,
  isAntiSybilRejected,
};
