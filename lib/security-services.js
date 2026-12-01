'use strict';

const crypto = require('crypto');
const http = require('http');
const https = require('https');

function truthy(value) {
  return value === true || value === 'true' || Number(value) === 1;
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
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
    const req = transport.request(parsed, {method, headers, timeout: Number(options.timeoutMs || 5000)}, (res) => {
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
  return policy;
}

async function fetchSignedPolicy(cfg) {
  const s = cfg.security_services || {};
  if (!truthy(s.enabled)) throw new Error('security services integration disabled');
  if (!s.policy_authority_url) throw new Error('security_services.policy_authority_url is required');
  const envelope = await requestJson(`${String(s.policy_authority_url).replace(/\/$/, '')}/v1/policy/latest`, {
    timeoutMs: s.timeout_ms,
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
  });
  const r = unwrapServiceResponse(result, 'stake verifier');
  if (!r) throw new Error('stake verifier returned no result');
  if (r.authoritative !== true || r.decision !== 'VALID') {
    throw new Error(`stake verification fail-closed: ${r.reason || r.decision || 'unverifiable'}`);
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
  });
  const result = unwrapServiceResponse(response, 'audit sink');
  if (!result || result.accepted !== true) {
    throw new Error('audit sink rejected event');
  }
  return result;
}

module.exports = {
  canonicalPolicyHash,
  verifyPolicyEnvelope,
  unwrapServiceResponse,
  fetchSignedPolicy,
  verifyStake,
  appendAudit,
};
