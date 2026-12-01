'use strict';

const assert = require('assert');
const crypto = require('crypto');
const security = require('../lib/security-services');

function privateKeyFromSeed(seed) {
  const prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
  return crypto.createPrivateKey({key: Buffer.concat([prefix, seed]), format: 'der', type: 'pkcs8'});
}

function publicKeyHex(privateKey) {
  return crypto.createPublicKey(privateKey).export({format:'der', type:'spki'}).subarray(-32).toString('hex');
}

const seed = Buffer.alloc(32, 7);
const sk = privateKeyFromSeed(seed);
const pk = publicKeyHex(sk);
const policy = {
  policy_id: 'anti-sybil-main',
  version: 3,
  issued_at: 100,
  expires_at: 200,
  issuer: 'policy-authority',
  anti_sybil: {require_verified_identity_remote: true, max_nodes_per_operator: 5},
  revoked: false,
};
const hash = security.canonicalPolicyHash(policy);
const signature = crypto.sign(null, Buffer.from(hash, 'utf8'), sk).toString('hex');
const envelope = {
  algorithm: 'ed25519',
  public_key_hex: pk,
  canonical_hash: hash,
  signature_hex: signature,
  policy,
};

assert.deepStrictEqual(security.verifyPolicyEnvelope(envelope, pk), policy);
assert.throws(() => security.verifyPolicyEnvelope({...envelope, canonical_hash: '0'.repeat(64)}, pk), /canonical hash mismatch/);
assert.throws(() => security.verifyPolicyEnvelope(envelope, '0'.repeat(64)), /not trusted/);

const cfg = {security_services: {enabled: true, stake_verifier_url: 'http://127.0.0.1:8789', timeout_ms: 100}};
assert.rejects(security.verifyStake(cfg, {
  node_key: 'n1', owner: 'o1', asset: 'PHX', amount_atoms: 100,
  tx_ref: 'tx1', locked_until: 200, expires_at: 300, required_min_atoms: 1,
}), /ECONNREFUSED|stake/);

console.log('security-services.test.js: PASS');
