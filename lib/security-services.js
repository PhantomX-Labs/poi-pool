'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');

function truthy(value) {
  return value === true || value === 'true' || Number(value) === 1;
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function tlsRequestOptions(cfg, url) {
  const security = cfg.security_services || {};
  const requireMtls = truthy(security.require_mtls);
  const caFile = String(security.ca_file || '').trim();
  const certFile = String(security.client_cert_file || '').trim();
  const keyFile = String(security.client_key_file || '').trim();
  const parsed = new URL(url);
  const hasTlsMaterial = Boolean(caFile || certFile || keyFile);
  if ((requireMtls || hasTlsMaterial) && parsed.protocol !== 'https:') {
    throw new Error('mTLS security service URLs must use https');
  }
  if ((certFile && !keyFile) || (!certFile && keyFile)) {
    throw new Error('security service mTLS client certificate and key must be configured together');
  }
  if (requireMtls && (!caFile || !certFile || !keyFile)) {
    throw new Error('mTLS requires security_services.ca_file, client_cert_file, and client_key_file');
  }
  if (parsed.protocol !== 'https:') return {};
  const options = {rejectUnauthorized: true};
  if (caFile) options.ca = fs.readFileSync(caFile);
  if (certFile) options.cert = fs.readFileSync(certFile);
  if (keyFile) options.key = fs.readFileSync(keyFile);
  return options;
}

async function requestJson(url, options = {}) {
  const parsed = new URL(url);
  const transport = parsed.protocol === 'https:' ? https : parsed.protocol === 'http:' ? http : null;
  if (!transport) throw new Error(`unsupported security service URL protocol: ${parsed.protocol}`);
  const method = String(options.method || 'GET').toUpperCase();
  const body = options.body == null ? null : JSON.stringify(options.body);
  const headers = {...(options.headers || {})};
  if (body) {
    headers['content-type'] = headers['content-type'] || 'application/json';
    headers['content-length'] = Buffer.byteLength(body);
  }
  return await new Promise((resolve, reject) => {
    const req = transport.request(parsed, {
      method,
      headers,
      timeout: Number(options.timeoutMs || 5000),
      ...(options.tls || {}),
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`security service HTTP ${res.statusCode || 0}`));
          return;
        }
        try { resolve(JSON.parse(text)); } catch (_) { reject(new Error('security service returned invalid JSON')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('security service timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

// Accepts both response envelopes used across PhantomX components:
//   {ok: true, result: ...}                  (legacy pool-side contract)
//   {status: "ok", data: ..., error: null}    (Rust security services)
function unwrapServiceResponse(body, label) {
  if (!body || typeof body !== 'object') {
    throw new Error(`${label} returned invalid JSON`);
  }
  if (Object.prototype.hasOwnProperty.call(body, 'ok')) {
    if (body.ok !== true) {
      const detail = body.error && (body.error.message || body.error.code);
      throw new Error(`${label} error: ${detail || 'request failed'}`);
    }
    return body.result;
  }
  if (body.status === 'ok') return body.data;
  const err = body.error || {};
  const detail = err.message || err.code || 'request failed';
  throw new Error(`${label} error: ${err.code ? `${err.code}: ` : ''}${detail}`);
}

function publicKeyFromHex(hex) {
  const key = Buffer.from(hex, 'hex');
  if (!/^[0-9a-f]{64}$/i.test(String(hex || '').trim()) || key.length !== 32) {
    throw new Error('invalid Ed25519 public key');
  }
  const prefix = Buffer.from('302a300506032b6570032100', 'hex');
  return crypto.createPublicKey({key: Buffer.concat([prefix, key]), format: 'der', type: 'spki'});
}

function spkiJsonValue(value) {
  return JSON.stringify(value);
}

function canonicalPolicyHash(policy) {
  const antiSybil = spkiJsonValue(policy.anti_sybil);
  const material =
    `policy_id=${policy.policy_id}|version=${policy.version}|issued_at=${policy.issued_at}|` +
    `expires_at=${policy.expires_at}|issuer=${policy.issuer}|revoked=${policy.revoked}|anti_sybil=${antiSybil}`;
  return sha256Hex(Buffer.from(material, 'utf8'));
}

function assertPolicyCurrent(policy, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) || policy.revoked !== false) {
    throw new Error('policy is missing or revoked');
  }
  if (!Number.isSafeInteger(policy.issued_at) || !Number.isSafeInteger(policy.expires_at) ||
      policy.issued_at < 0 || policy.expires_at <= policy.issued_at) {
    throw new Error('policy validity interval is invalid');
  }
  if (policy.issued_at > nowSeconds) throw new Error('policy is not yet valid');
  if (policy.expires_at <= nowSeconds) throw new Error('policy has expired');
  if (!policy.anti_sybil || typeof policy.anti_sybil !== 'object' || Array.isArray(policy.anti_sybil)) {
    throw new Error('policy anti_sybil rules are invalid');
  }
  for (const key of ['require_verified_identity_remote', 'require_full_signed_identity_remote', 'require_operator_wallet_proof']) {
    if (policy.anti_sybil[key] != null && typeof policy.anti_sybil[key] !== 'boolean') {
      throw new Error(`policy anti_sybil.${key} must be boolean`);
    }
  }
  for (const key of ['max_nodes_per_operator', 'max_nodes_per_wallet', 'max_nodes_per_endpoint_prefix']) {
    if (policy.anti_sybil[key] != null &&
        (!Number.isSafeInteger(policy.anti_sybil[key]) || policy.anti_sybil[key] < 1)) {
      throw new Error(`policy anti_sybil.${key} must be a positive integer`);
    }
  }
  return policy.anti_sybil;
}

function verifyPolicyEnvelope(envelope, trustedPublicKeyHex) {
  if (!envelope || envelope.algorithm !== 'ed25519') throw new Error('unsupported policy signature algorithm');
  if (!trustedPublicKeyHex) throw new Error('trusted policy public key is required');
  if (String(envelope.public_key_hex).toLowerCase() !== String(trustedPublicKeyHex).trim().toLowerCase()) {
    throw new Error('policy envelope public key is not trusted');
  }
  const policy = envelope.policy;
  if (!policy || policy.revoked) throw new Error('policy is revoked');
  const expectedHash = canonicalPolicyHash(policy);
  if (envelope.canonical_hash !== expectedHash) throw new Error('policy canonical hash mismatch');
  const publicKey = publicKeyFromHex(trustedPublicKeyHex);
  const signature = Buffer.from(envelope.signature_hex, 'hex');
  if (signature.length !== 64) throw new Error('invalid policy signature');
  if (!crypto.verify(null, Buffer.from(expectedHash, 'utf8'), publicKey, signature)) {
    throw new Error('invalid policy signature');
  }
  assertPolicyCurrent(policy);
  return policy;
}

async function fetchSignedPolicy(cfg) {
  const s = cfg.security_services || {};
  if (!truthy(s.enabled)) throw new Error('security services integration disabled');
  if (!s.policy_authority_url) throw new Error('security_services.policy_authority_url is required');
  const envelope = await requestJson(`${String(s.policy_authority_url).replace(/\/$/, '')}/v1/policy/latest`, {
    timeoutMs: s.timeout_ms,
    tls: tlsRequestOptions(cfg, s.policy_authority_url),
  });
  const result = unwrapServiceResponse(envelope, 'policy authority');
  if (!result) throw new Error('policy authority returned no published policy');
  return verifyPolicyEnvelope(result, s.policy_trusted_pubkey_hex);
}

async function verifyStake(cfg, request) {
  const s = cfg.security_services || {};
  if (!truthy(s.enabled)) throw new Error('security services integration disabled');
  if (!s.stake_verifier_url) throw new Error('security_services.stake_verifier_url is required');
  const result = await requestJson(`${String(s.stake_verifier_url).replace(/\/$/, '')}/v1/stake/verify`, {
    method: 'POST',
    timeoutMs: s.timeout_ms,
    body: request,
    tls: tlsRequestOptions(cfg, s.stake_verifier_url),
  });
  const r = unwrapServiceResponse(result, 'stake verifier');
  if (!r) throw new Error('stake verifier returned no result');
  if (r.authoritative !== true || r.decision !== 'VALID') {
    throw new Error(`stake verification fail-closed: ${r.reason || r.decision || 'unverifiable'}`);
  }
  return r;
}

async function verifyStakeBind(cfg, request) {
  const s = cfg.security_services || {};
  if (!truthy(s.enabled)) throw new Error('security services integration disabled');
  if (!s.stake_verifier_url) throw new Error('security_services.stake_verifier_url is required');
  const result = await requestJson(`${String(s.stake_verifier_url).replace(/\/$/, '')}/v1/stake/bind/verify`, {
    method: 'POST',
    timeoutMs: s.timeout_ms,
    body: request,
    tls: tlsRequestOptions(cfg, s.stake_verifier_url),
  });
  const r = unwrapServiceResponse(result, 'stake verifier');
  if (!r) throw new Error('stake bind verifier returned no result');
  if (r.bound !== true) {
    throw new Error(`stake bind fail-closed: ${r.reason || (r.audit && r.audit.verification_result) || 'unverifiable'}`);
  }
  return r;
}

async function appendAudit(cfg, event) {
  const s = cfg.security_services || {};
  if (!truthy(s.enabled)) throw new Error('security services integration disabled');
  if (!s.audit_sink_url) throw new Error('security_services.audit_sink_url is required');
  const response = await requestJson(`${String(s.audit_sink_url).replace(/\/$/, '')}/v1/audit/append`, {
    method: 'POST',
    timeoutMs: s.timeout_ms,
    body: {source: 'poi-pool', event},
    tls: tlsRequestOptions(cfg, s.audit_sink_url),
  });
  const result = unwrapServiceResponse(response, 'audit sink');
  if (!result || result.accepted !== true) {
    throw new Error('audit sink rejected event');
  }
  return result;
}

module.exports = {
  canonicalPolicyHash,
  assertPolicyCurrent,
  verifyPolicyEnvelope,
  unwrapServiceResponse,
  tlsRequestOptions,
  fetchSignedPolicy,
  verifyStake,
  verifyStakeBind,
  appendAudit,
};
