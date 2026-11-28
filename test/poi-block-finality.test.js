'use strict';

// Focused regression test for verifier/BFT finalization of a pool-authorized
// PhantomX block. The RPC client is mocked, so no node is contacted.
const assert = require('assert');
const crypto = require('crypto');
const {defaults} = require('../lib/config');
const {createPoiBlockFinalizer} = require('../lib/poi-block-finality');
const {verifierKeys, privateKeyFromSecretHex} = require('../lib/poi-verification');

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function keypair(label) {
  const seed = crypto.createHash('sha256').update(`poi-block-finality-test:${label}`).digest();
  const privateKey = crypto.createPrivateKey({key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8'});
  const pub = crypto.createPublicKey(privateKey).export({format: 'der', type: 'spki'}).subarray(-32);
  return {seed, pub: pub.toString('hex'), secret: Buffer.concat([seed, pub]).toString('hex')};
}

const primary = keypair('primary');
const cfg = {
  network: {network: 'testnet'},
  verification: {
    ...defaults.verification,
    enabled: true,
    finalize_blocks: true,
    verifier_count: 2,
    verifier_pubkey: primary.pub,
    verifier_secret_hex: primary.secret,
  },
};

const blockHash = 'c'.repeat(64);
const rewardAddress = 'tphx1qfinalitytest';
process.env.PHANTOMX_ADMIN_TOKEN = 'focused-admin-token';

const keys = verifierKeys(cfg);
assert.strictEqual(keys.length, 2, 'two verifier identities are derived for finality quorum');
const pubkeys = new Set(keys.map((k) => k.pubkey));
const registeredVerifiers = new Map();
const seenAttestations = [];
const calls = [];

const rpc = {
  async callRpcAsync(_cfg, method, params = {}) {
    calls.push({method, params});
    switch (method) {
      case 'verifier_list':
        return {verifiers_json: JSON.stringify([...registeredVerifiers.entries()].map(([pubkey, entry]) => ({pubkey, ...entry, status: 'ACTIVE'})))};
      case 'getnewaddress':
        return {address: `tphx1qfinality-${params.label}`};
      case 'verifier_register_challenge':
        assert.strictEqual(params.owner, `tphx1qfinality-${params.id}`, 'challenge binds the verifier-specific address');
        return {challenge_id: `challenge-${params.id}`, payload_hex: Buffer.from(`PoP:${params.id}:${params.pubkey}:${params.owner}`).toString('hex')};
      case 'verifier_register':
        assert.strictEqual(params.address, params.owner, 'registered address and owner match the challenge');
        registeredVerifiers.set(params.pubkey, {id: params.id, address: params.address});
        return {status: 'registered', verifier_json: '{}'};
      case 'verifier_set_status': {
        assert.strictEqual(params.admin_token, 'focused-admin-token', 'admin token is forwarded for activation');
        assert.strictEqual(params.status, 'ACTIVE');
        return {status: 'ok'};
      }
      case 'verifier_heartbeat':
        return {status: 'ok', finality_effect: 'none_liveness_only'};
      case 'poi_submit_attestation': {
        assert.ok(pubkeys.has(params.verifier_pubkey), 'attestation uses a configured verifier');
        const message = `PHX/poi/attest/v2|testnet|1|1|${blockHash}|1|${params.verifier_pubkey}|${params.timestamp}`;
        const publicKey = crypto.createPublicKey({
          key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(params.verifier_pubkey, 'hex')]),
          format: 'der',
          type: 'spki',
        });
        assert.ok(crypto.verify(null, Buffer.from(message, 'utf8'), publicKey, Buffer.from(params.signature, 'hex')),
          'attestation signature matches the node v2 message contract');
        seenAttestations.push(params.verifier_pubkey);
        return {status: 'accepted', attestations: String(seenAttestations.length), quorum_required: '2'};
      }
      case 'getblockchaininfo':
        return {bestblockhash: blockHash, blocks: '1', network: 'testnet'};
      case 'getpoiblockbinding':
        return {block_hash: blockHash, session_worker_id: 'poi-worker.qt', reward_address: rewardAddress, epoch: '1', height: '1'};
      case 'getfinalityinfo':
        return {finality_status: 'finalized', finalized_hash: blockHash, aggregator_finalized: 'true'};
      default:
        throw new Error(`unexpected RPC method ${method}`);
    }
  },
};

(async () => {
  const finalizer = createPoiBlockFinalizer({cfg, rpc});
  const first = await finalizer.finalizeLatest({rewardAddress});
  if (first.status !== 'finalized') console.error('finality debug', first);
  assert.strictEqual(first.status, 'finalized', 'block finality result is reported as finalized');
  assert.strictEqual(first.block_hash, blockHash);
  assert.strictEqual(seenAttestations.length, 2, 'both verifiers attest the block');
  assert.strictEqual(new Set(seenAttestations).size, 2, 'verifier attestations are distinct');
  assert.ok(calls.some((c) => c.method === 'verifier_register'));
  assert.ok(calls.some((c) => c.method === 'getnewaddress'));
  assert.ok(calls.some((c) => c.method === 'verifier_heartbeat'));
  assert.strictEqual(new Set([...registeredVerifiers.values()].map((entry) => entry.address)).size, 2,
    'each verifier uses a distinct payout address');

  const heartbeatsBefore = calls.filter((c) => c.method === 'verifier_heartbeat').length;
  const liveness = await finalizer.refreshVerifierLiveness();
  assert.strictEqual(liveness.status, 'ok', 'verifier liveness can be refreshed without a new block');
  assert.strictEqual(liveness.refreshed.length, keys.length, 'both configured verifiers receive a fresh heartbeat');
  assert.strictEqual(calls.filter((c) => c.method === 'verifier_heartbeat').length, heartbeatsBefore + keys.length,
    'heartbeats are independent of block finalization');

  // Liveness must not require admin credentials when the verifier is already
  // ACTIVE: a fresh heartbeat is sufficient and must not mutate status.
  const adminTokenBefore = process.env.PHANTOMX_ADMIN_TOKEN;
  delete process.env.PHANTOMX_ADMIN_TOKEN;
  try {
    const setStatusBefore = calls.filter((c) => c.method === 'verifier_set_status').length;
    const heartbeatsBeforeNoAdmin = calls.filter((c) => c.method === 'verifier_heartbeat').length;
    const livenessNoAdmin = await finalizer.refreshVerifierLiveness();
    assert.strictEqual(livenessNoAdmin.status, 'ok', 'liveness refresh works without an admin token');
    assert.strictEqual(calls.filter((c) => c.method === 'verifier_set_status').length, setStatusBefore,
      'liveness refresh does not change verifier status');
    assert.strictEqual(calls.filter((c) => c.method === 'verifier_heartbeat').length, heartbeatsBeforeNoAdmin + keys.length,
      'liveness refresh still sends one heartbeat per verifier');
  } finally {
    process.env.PHANTOMX_ADMIN_TOKEN = adminTokenBefore;
  }

  const second = await finalizer.finalizeLatest({rewardAddress});
  assert.strictEqual(second.status, 'already_finalized', 'finalization is idempotent in-process');
  assert.strictEqual(seenAttestations.length, 2, 'no duplicate attestations on repeat calls');

  assert.strictEqual(privateKeyFromSecretHex(keys[0].secretHex).publicKeyHex, keys[0].pubkey, 'derived secret matches public key');
  console.log('PASS PoI verifier/BFT block finality flow');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
