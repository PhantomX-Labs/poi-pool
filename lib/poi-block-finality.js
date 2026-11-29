'use strict';

// Pool-side verifier finalization for pool-authorized PhantomX blocks.
//
// The node finalizes a block only after registered, active verifiers submit
// valid attestations over its v2 attestation message. This module uses the
// same verifier identities as the PoI certificate flow, so a pool-authorized
// block carries both aggregator evidence and independent verifier/BFT
// finality evidence.

const crypto = require('crypto');
const defaultRpc = require('./rpc');
const {verifierKeys, privateKeyFromSecretHex, rpcCall, redactSecrets} = require('./poi-verification');

function parseVerifiers(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function isIgnorableRegisterError(message) {
  const text = String(message || '');
  return /identity conflict|already registered|challenge already consumed|challenge replay/i.test(text);
}

function signMessage(message, secretHex) {
  const {privateKey} = privateKeyFromSecretHex(secretHex);
  const data = Buffer.isBuffer(message) ? message : Buffer.from(message, 'utf8');
  return crypto.sign(null, data, privateKey).toString('hex');
}

/**
 * Creates an idempotent block-finality helper. `rpc` is injectable so focused
 * tests can exercise the full flow without contacting a PhantomX node.
 */
function createPoiBlockFinalizer({cfg, rpc = defaultRpc, cache = new Map()} = {}) {
  const v = (cfg && cfg.verification) || {};
  const seen = new Set();

  function adminToken() {
    return String(v.admin_token || process.env.PHANTOMX_ADMIN_TOKEN || '').trim();
  }

  async function registeredVerifiers() {
    const listed = await rpcCall(rpc, cfg, 'verifier_list', {});
    const byPubkey = new Map();
    for (const entry of parseVerifiers(listed && listed.verifiers_json)) {
      const pubkey = String(entry && entry.pubkey || '').trim().toLowerCase();
      if (!pubkey) continue;
      byPubkey.set(pubkey, {
        id: String(entry.id || ''),
        address: String(entry.address || entry.owner || ''),
      });
    }
    return byPubkey;
  }

  async function ensureVerifiers(keys, rewardAddress) {
    const token = adminToken();
    if (!token) {
      throw new Error('block finalization requires verification.admin_token or PHANTOMX_ADMIN_TOKEN');
    }
    if (!rewardAddress || rewardAddress === 'local') {
      throw new Error('block finalization requires a valid pool-session reward address');
    }

    let present = await registeredVerifiers();
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (present.has(key.pubkey)) continue;
      const id = `pool-verifier-${i + 1}`;
      // The node rejects identity rebinding when two verifiers share an
      // address. Each verifier therefore owns a distinct payout address.
      const generated = await rpcCall(rpc, cfg, 'getnewaddress', {label: id});
      const address = String(generated && generated.address || '').trim();
      if (!address) throw new Error(`verifier ${id} did not receive a payout address`);
      const challenge = await rpcCall(rpc, cfg, 'verifier_register_challenge', {
        id,
        pubkey: key.pubkey,
        owner: address,
      });
      const payloadHex = challenge && challenge.payload_hex;
      if (!payloadHex || !/^[0-9a-f]+$/i.test(payloadHex) || payloadHex.length % 2 !== 0) {
        throw new Error(`verifier challenge for ${id} did not return a valid payload_hex`);
      }
      const popSig = signMessage(Buffer.from(payloadHex, 'hex'), key.secretHex);
      try {
        await rpcCall(rpc, cfg, 'verifier_register', {
          id,
          address,
          endpoint: '127.0.0.1:3000',
          pubkey: key.pubkey,
          owner: address,
          challenge_id: challenge.challenge_id,
          pop_sig: popSig,
        });
      } catch (e) {
        if (!isIgnorableRegisterError(e && e.message)) throw e;
      }
      present = await registeredVerifiers();
      if (!present.has(key.pubkey)) {
        throw new Error(`verifier ${id} was not registered with the node`);
      }
    }

    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const id = `pool-verifier-${i + 1}`;
      await rpcCall(rpc, cfg, 'verifier_set_status', {
        id: present.get(key.pubkey).id || id,
        status: 'ACTIVE',
        admin_token: token,
      });
      await rpcCall(rpc, cfg, 'verifier_heartbeat', {
        id: present.get(key.pubkey).id || id,
        endpoint: '127.0.0.1:3000',
      });
    }
  }

  // Verifier liveness must not depend on a new block arriving. A stopped or
  // failing block candidate would otherwise let every heartbeat expire, which
  // triggers the daemon's fail-closed rule and prevents recovery.
  async function refreshVerifierLiveness() {
    if (v.enabled === false || v.finalize_blocks === false) return {status: 'disabled'};
    const token = adminToken();
    try {
      const keys = verifierKeys(cfg);
      const present = await registeredVerifiers();
      const refreshed = [];
      for (const key of keys) {
        const entry = present.get(key.pubkey);
        if (!entry) continue;
        // A heartbeat is a liveness signal, not a status change. Sending it
        // first keeps liveness independent of the admin token and avoids a
        // needless state transition when the verifier is already ACTIVE.
        try {
          await rpcCall(rpc, cfg, 'verifier_heartbeat', {
            id: entry.id,
            endpoint: '127.0.0.1:3000',
          });
        } catch (e) {
          const reason = String(e && e.message ? e.message : e);
          const needsActivation = /eligible|status|ACTIVE|SUSPENDED|PENDING/i.test(reason);
          if (!needsActivation) throw e;
          if (!token) throw new Error('reactivating a verifier requires verification.admin_token or PHANTOMX_ADMIN_TOKEN');
          await rpcCall(rpc, cfg, 'verifier_set_status', {
            id: entry.id,
            status: 'ACTIVE',
            admin_token: token,
          });
          await rpcCall(rpc, cfg, 'verifier_heartbeat', {
            id: entry.id,
            endpoint: '127.0.0.1:3000',
          });
        }
        refreshed.push(entry.id);
      }
      return {status: refreshed.length === keys.length ? 'ok' : 'partial', refreshed};
    } catch (e) {
      const reason = redactSecrets(cfg, e && e.message ? e.message : String(e));
      cache.set('poi:verifier-liveness:error', {reason, at: Date.now()});
      return {status: 'failed', reason};
    }
  }

  async function finalizeLatest({rewardAddress} = {}) {
    if (v.enabled === false || v.finalize_blocks === false) {
      return {status: 'disabled'};
    }
    try {
      const keys = verifierKeys(cfg);
      // Core enforces the height-dependent quorum: 1 for the bootstrap
      // verifier before height 8000, 2 from activation onward.
      const minQuorum = Math.max(1, Number(v.min_quorum) || 1);
      if (keys.length < minQuorum) {
        throw new Error(`verification.verifier_count must be at least ${minQuorum} for block finalization quorum`);
      }
      const chain = await rpcCall(rpc, cfg, 'getblockchaininfo', {});
      const blockHash = String(chain && chain.bestblockhash || '').trim().toLowerCase();
      if (!blockHash) return {status: 'no_block'};
      if (seen.has(blockHash)) return {status: 'already_finalized', block_hash: blockHash};

      const binding = await rpcCall(rpc, cfg, 'getpoiblockbinding', {block_hash: blockHash});
      if (!binding || !binding.session_worker_id) {
        return {status: 'not_pool_authorized', block_hash: blockHash};
      }
      // Keep the real binding identity so the pool can record the finalized
      // block on the public Blocks page without inventing a PoW finder.
      const blockRewardAddress = String(binding.reward_address || rewardAddress || '').trim();
      const blockWorkerId = String(binding.session_worker_id).trim();

      const network = String(chain.network || 'mainnet').trim().toLowerCase();
      const epoch = Number(binding.epoch || 1);
      const height = Number(binding.height || chain.blocks || 0);
      if (!Number.isInteger(epoch) || epoch < 1 || !Number.isInteger(height) || height < 1) {
        throw new Error('block binding returned an invalid epoch or height');
      }

      await ensureVerifiers(keys, blockRewardAddress);

      const now = Math.floor(Date.now() / 1000);
      const responses = [];
      for (const key of keys) {
        const message = `PHX/poi/attest/v2|${network}|1|${epoch}|${blockHash}|${height}|${key.pubkey}|${now}`;
        const signature = signMessage(message, key.secretHex);
        responses.push(await rpcCall(rpc, cfg, 'poi_submit_attestation', {
          block_hash: blockHash,
          height: String(height),
          epoch: String(epoch),
          verifier_pubkey: key.pubkey,
          timestamp: String(now),
          signature,
        }));
      }

      const finality = await rpcCall(rpc, cfg, 'getfinalityinfo', {});
      const finalized = String(finality && finality.finality_status || '') === 'finalized' &&
                        String(finality && finality.finalized_hash || '').toLowerCase() === blockHash;
      if (finalized) seen.add(blockHash);
      cache.set(`poi:block-finality:${blockHash}`, {status: finalized ? 'finalized' : 'pending', at: Date.now()});
      return {
        status: finalized ? 'finalized' : 'pending_attestation',
        block_hash: blockHash,
        height: String(height),
        epoch: String(epoch),
        reward_address: blockRewardAddress || null,
        worker_id: blockWorkerId || null,
        attestations: responses.map((r) => String(r && r.status || 'accepted')),
        finality_status: String(finality && finality.finality_status || 'unknown'),
      };
    } catch (e) {
      const reason = redactSecrets(cfg, e && e.message ? e.message : String(e));
      cache.set('poi:block-finality:error', {reason, at: Date.now()});
      return {status: 'failed', reason};
    }
  }

  return {finalizeLatest, refreshVerifierLiveness};
}

module.exports = {createPoiBlockFinalizer};
