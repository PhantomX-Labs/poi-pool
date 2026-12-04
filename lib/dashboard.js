'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {URL} = require('url');
const logger = require('./logger');
const db = require('./db');
const block = require('./block');
const {state, snapshot} = require('./state');
const cryptoUtil = require('./crypto_util');
const netutil = require('./netutil');
const coinRpc = require('./coin_rpc');
const rpc = require('./rpc');
const {AdminStore} = require('./admin/store');
const {RuntimeManager} = require('./admin/runtime');
const {AuthManager, getClientIp, checkRateLimit, recordLoginFail, recordLoginSuccess} = require('./admin/auth');
const payout = require('./payout');
const {createPoiCertificateClient} = require('./poi-verification');
const {createPoiBlockFinalizer} = require('./poi-block-finality');
const {createPoiBlockSync} = require('./poi-block-sync');
const {createSpeedtestHandler} = require('./speedtest');
const apiDocs = require('./api-docs');
const {renderApiExplorerHtml} = require('./api-explorer');
const {WORKER_PROTOCOL_CURRENT, WORKER_PROTOCOL_MIN} = require('./config');
const {assertPolicyCurrent, verifyStake, verifyStakeBind} = require('./security-services');
const {createSecurityAudit} = require('./security-audit');
const {endpointPrefix, isLoopbackAddress, policyError} = require('./anti-sybil-policy');

function sendJson(res, code, obj, extraHeaders={}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Pragma':'no-cache', ...extraHeaders});
  res.end(body);
}

function sendHtml(res, code, body, extraHeaders={}) {
  res.writeHead(code, {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Pragma':'no-cache', ...extraHeaders});
  res.end(body);
}

function readBody(req, limit=1024*1024) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > limit) { reject(new Error('Payload too large')); req.destroy(); }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); }
      catch (e) { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

// Worker-facing endpoints get a much smaller, byte-capped body than the
// unrestricted dashboard readBody. Unknown properties are intentionally kept
// so newer wallets can add fields without breaking this server.
function readWorkerBody(req, limit = 16384) {
  return new Promise((resolve, reject) => {
    let done = false;
    const fail = (message) => {
      if (done) return;
      done = true;
      reject(new Error(message));
      req.destroy();
    };
    const declared = Number(req && req.headers && req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) return fail('Payload too large');
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) return fail('Payload too large');
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      if (!chunks.length) return resolve({});
      let parsed;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch (e) { return reject(new Error('Invalid JSON body')); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return reject(new Error('JSON object body required'));
      }
      resolve(parsed);
    });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

const WORKER_ID_FORMAT = 'pool_id/address.workername';
const WORKER_NAME_PATTERN = '^[A-Za-z0-9._-]{1,64}$';

// Session tokens are shared with the PhantomX node. Both sides must use the
// same secret and the exact same pipe-delimited preimage, lowercase hex out.
function deriveSessionToken(secret, workerId, epoch, evidenceHashHex) {
  const preimage = `${secret}|${workerId}|${epoch}|${evidenceHashHex}`;
  return crypto.createHash('sha256').update(preimage, 'utf8').digest('hex');
}

function maskCoinSecrets(coin) {
  if (!coin) return coin;
  const c = JSON.parse(JSON.stringify(coin));
  if (c.wallet_config) {
    for (const k of coinRpc.SECRET_KEYS) if (c.wallet_config[k]) c.wallet_config[k] = '***';
  }
  if (c.daemon_config) {
    c.daemon_config = coinRpc.maskDaemonConfig(c.daemon_config);
  }
  return c;
}

function activeCoinOf(runtime) {
  if (!runtime) return null;
  if (runtime.getActiveCoin) return runtime.getActiveCoin();
  const enabled = runtime.getEnabledCoins ? runtime.getEnabledCoins() : [];
  return enabled[0] || (runtime.getCoins ? runtime.getCoins()[0] : null) || null;
}

// Builds the HTTP handler used by the unified web server (port 3000).
// It intentionally does not create a listener: there is only one web process.
const MEASUREMENT_FRESH_MS = 30 * 60 * 1000;
const POI_DIFFICULTY_CACHE_MS = 5000;
const POI_DIFFICULTY_FORMULA = 'max(1, blocktime_base_ms / target_block_interval_ms)';
const POI_DIFFICULTY_NOTE = 'Core pacing ratio; not a PoW hash target.';
const BINARY_RATE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB', 'ZiB'];

// Display-only PoI Difficulty. The pool never computes the ratio locally; it
// only formats the exact numeric value returned by Core getpoiinfo.
function unavailablePoiDifficulty(reason) {
  return {
    poi_difficulty: null,
    poi_difficulty_display: 'Not Available',
    poi_difficulty_availability: 'not_available',
    poi_difficulty_source: 'not_available',
    poi_difficulty_formula: POI_DIFFICULTY_FORMULA,
    poi_difficulty_note: POI_DIFFICULTY_NOTE,
    poi_difficulty_inputs: null,
    poi_difficulty_reason: reason || 'Core PoI information is not available.',
  };
}

// Binary rate display for verified pool-observed throughput, e.g. 6.100 MiB/s.
function formatBinaryRate(bytesPerSec) {
  const n = Number(bytesPerSec);
  if (!Number.isFinite(n) || n <= 0) return 'not_available';
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < BINARY_RATE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(3)} ${BINARY_RATE_UNITS[unit]}/s`;
}

function createHandler(cfg, opts = {}) {
  const store = cfg._adminStore || new AdminStore(db);
  if (!cfg._adminStore) store.ensureInitialized(cfg);
  logger.setDb(store);
  const runtime = cfg._runtime || new RuntimeManager(cfg, store);
  cfg._runtime = runtime; cfg._adminStore = store;
  // Injected in focused tests so no node connection is required.
  const poiCertificateClient = opts.poiCertificateClient || createPoiCertificateClient({cfg, rpc: opts.rpc || rpc});
  const poiBlockFinalizer = opts.poiBlockFinalizer || createPoiBlockFinalizer({cfg, rpc: opts.rpc || rpc});
  // Public measurements must come from a public client address. Local tests
  // opt in explicitly; production never records loopback/private probes.
  const allowPrivateSpeedtest = !!(cfg.speedtest && cfg.speedtest.allow_private_clients) ||
    process.env.PHX_SPEEDTEST_ALLOW_PRIVATE === 'true';
  const rpcClient = opts.rpc || rpc;
  const clientAddressFor = typeof opts.clientAddressFor === 'function' ? opts.clientAddressFor : getClientIp;
  const securityAudit = opts.securityAudit || createSecurityAudit(cfg, {logger});
  cfg._securityAudit = securityAudit;
  try { securityAudit.start(); } catch (err) {
    if (securityAudit.required) throw err;
    logger.warn(`security audit start failed: ${err && err.message ? err.message : String(err)}`);
  }

  // Worker protocol policy. Defaults come from lib/config.js; explicit config
  // values still win through the ordinary deep merge.
  const wpCfg = cfg.worker_protocol || {};
  const wpNumber = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
  const workerProtocol = {
    current: WORKER_PROTOCOL_CURRENT,
    min: WORKER_PROTOCOL_MIN,
    cutoverHeight: wpNumber(wpCfg.legacy_token_cutover_height, 8000),
    maxRequestBytes: wpNumber(wpCfg.max_request_bytes, 16384),
  };
  // Test seam matching the other injected Core clients. Production uses the
  // cached chain-height lookup below; a failed lookup never rejects legacy v1.
  const networkHeight = typeof opts.networkHeightFor === 'function' ? opts.networkHeightFor : networkHeightFor;

  async function workerRequest(req, coin) {
    const body = await readWorkerBody(req, workerProtocol.maxRequestBytes);
    const rawVersion = body.protocol_version != null ? body.protocol_version : body.protocolVersion;
    const version = rawVersion == null ? 1 : Number(rawVersion);
    if (!Number.isInteger(version) || version < workerProtocol.min || version > workerProtocol.current) {
      throw new Error(`unsupported protocol_version: ${String(rawVersion)}`);
    }
    const hasLegacyToken = body.auth_token != null || body.authToken != null;
    if (hasLegacyToken) {
      if (version >= 2) {
        throw new Error('auth_token/authToken is not accepted with protocol_version 2');
      }
      let height = null;
      try { height = await networkHeight(coin); } catch (_) { height = null; }
      const h = Number(height);
      if (Number.isFinite(h) && h >= workerProtocol.cutoverHeight) {
        throw new Error(`auth_token/authToken is no longer accepted at chain height ${h} (cutover ${workerProtocol.cutoverHeight})`);
      }
    }
    // Legacy tokens are ignored here as well as in db.authenticatePoiWorker:
    // they are never forwarded as credentials during the compatibility window.
    return {body, protocolVersion: version};
  }

  function antiSybilPolicy() {
    const security = cfg.security_services || {};
    const enabled = security.enabled === true || security.enabled === 'true' || Number(security.enabled) === 1;
    if (!enabled) return null;
    const required = security.require_policy_authority === true ||
      security.require_policy_authority === 'true' || Number(security.require_policy_authority) === 1;
    const policy = cfg._signed_anti_sybil_policy;
    if (!policy) {
      if (required) throw policyError('anti_sybil_policy_unavailable', 'signed anti-sybil policy is required but unavailable', 503);
      return null;
    }
    try {
      return assertPolicyCurrent(policy);
    } catch (e) {
      throw policyError('anti_sybil_policy_unavailable', `signed anti-sybil policy is unusable: ${e.message}`, 503);
    }
  }

  function parseRemoteNodeIdentity(body) {
    const identity = body && (body.node_identity || body.nodeIdentity);
    if (!identity || typeof identity !== 'object' || Array.isArray(identity)) {
      throw policyError('full_signed_identity_required', 'a signed node_identity is required by the anti-sybil policy');
    }
    const nodePubkey = String(identity.node_pubkey_hex || '').trim().toLowerCase();
    const operatorPubkey = String(identity.operator_pubkey_hex || '').trim().toLowerCase();
    const nonce = String(identity.nonce_hex || '').trim().toLowerCase();
    const signature = String(identity.signature_hex || '').trim().toLowerCase();
    const walletAddress = String(identity.wallet_address || '').trim();
    const networkEndpoint = String(identity.network_endpoint || '').trim();
    const registeredAt = Number(identity.registered_at);
    const expiresAt = Number(identity.expires_at);
    const version = Number(identity.version);
    const ownershipWalletPubkey = String(identity.ownership_wallet_pubkey_hex || '').trim().toLowerCase();
    const ownershipOperatorSignature = String(identity.ownership_operator_signature_hex || '').trim().toLowerCase();
    const ownershipWalletSignature = String(identity.ownership_wallet_signature_hex || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(nodePubkey) || !/^[0-9a-f]{64}$/.test(operatorPubkey) ||
        !/^[0-9a-f]{64}$/.test(nonce) || !/^[0-9a-f]{128}$/.test(signature)) {
      throw policyError('full_signed_identity_invalid', 'node_identity contains invalid public key, nonce, or signature');
    }
    const ownershipPresent = ownershipWalletPubkey || ownershipOperatorSignature || ownershipWalletSignature;
    if (ownershipPresent &&
        (!/^[0-9a-f]{64}$/.test(ownershipWalletPubkey) ||
         !/^[0-9a-f]{128}$/.test(ownershipOperatorSignature) ||
         !/^[0-9a-f]{128}$/.test(ownershipWalletSignature))) {
      throw policyError('full_signed_identity_invalid', 'node_identity ownership proof is malformed');
    }
    if (!walletAddress || walletAddress.length > 128 || !networkEndpoint || networkEndpoint.length > 256 ||
        !Number.isSafeInteger(registeredAt) || registeredAt <= 0 ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= registeredAt ||
        version !== 1) {
      throw policyError('full_signed_identity_invalid', 'node_identity claims are incomplete or invalid');
    }
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (registeredAt > nowSeconds || expiresAt <= nowSeconds) {
      throw policyError('full_signed_identity_expired', 'node_identity is not currently valid');
    }
    const parsed = {
      node_pubkey_hex: nodePubkey,
      operator_pubkey_hex: operatorPubkey,
      wallet_address: walletAddress,
      network_endpoint: networkEndpoint,
      registered_at: String(registeredAt),
      expires_at: String(expiresAt),
      version: String(version),
      nonce_hex: nonce,
      signature_hex: signature,
    };
    if (ownershipPresent) {
      parsed.ownership_wallet_pubkey_hex = ownershipWalletPubkey;
      parsed.ownership_operator_signature_hex = ownershipOperatorSignature;
      parsed.ownership_wallet_signature_hex = ownershipWalletSignature;
    }
    return parsed;
  }

  async function verifyRemoteWorkerIdentity(body, coin, clientIp, workerId, register) {
    const rules = antiSybilPolicy();
    if (!rules || isLoopbackAddress(clientIp) ||
        (rules.require_full_signed_identity_remote !== true &&
         rules.require_verified_identity_remote !== true)) return null;

    const identity = parseRemoteNodeIdentity(body);
    if (rules.require_operator_wallet_proof === true && !identity.ownership_wallet_pubkey_hex) {
      throw policyError('full_signed_identity_required', 'operator/wallet ownership proof is required by the anti-sybil policy');
    }
    const requestedOperator = String(body.operator_id || body.operatorId || '').trim().toLowerCase();
    const requestedWallet = String(body.address || body.wallet_address || body.walletAddress || '').trim();
    if (requestedOperator && requestedOperator !== identity.operator_pubkey_hex) {
      throw policyError('full_signed_identity_mismatch', 'operator_id must match the signed operator public key');
    }
    if (requestedWallet && requestedWallet !== identity.wallet_address) {
      throw policyError('full_signed_identity_mismatch', 'wallet address must match the signed identity');
    }

    const coinId = coin ? coin.id : 1;
    const wid = String(workerId || body.worker_id || body.workerId || '').trim();
    if (!wid) throw policyError('anti_sybil_identity_missing', 'worker_id is required with a signed identity');
    if (!db.getPoiWorkerIdentityBinding) {
      throw policyError('anti_sybil_identity_unavailable', 'worker identity bindings are unavailable', 503);
    }
    const binding = db.getPoiWorkerIdentityBinding(coinId, wid);
    if (register) {
      if (binding.ok && binding.identity_pubkey_hex &&
          String(binding.identity_pubkey_hex).toLowerCase() !== identity.node_pubkey_hex) {
        throw policyError('full_signed_identity_mismatch', 'node_identity does not match the worker registration');
      }
    } else {
      if (!binding.ok || !binding.identity_pubkey_hex) {
        throw policyError('full_signed_identity_required', 'worker must be registered with a Core-verified identity first');
      }
      if (String(binding.identity_pubkey_hex).toLowerCase() !== identity.node_pubkey_hex) {
        throw policyError('full_signed_identity_mismatch', 'node_identity does not match the worker registration');
      }
    }

    const rpcCfg = {...cfg, network: coinRpc.networkFromCoin(coin, cfg.network)};
    const method = register ? 'anti_sybil_register_identity' : 'anti_sybil_verify_identity';
    let result;
    try {
      result = await rpcClient.callRpcAsync(rpcCfg, method, identity);
    } catch (error) {
      const message = String(error && error.message || error);
      if (message.includes('anti_sybil_rejected:')) {
        throw policyError('full_signed_identity_rejected', 'Core rejected the signed node identity');
      }
      throw policyError('anti_sybil_identity_unavailable', 'Core identity verification is unavailable', 503);
    }
    if (!result || (result.verified !== true && result.verified !== 'true') ||
        String(result.node_pubkey_hex || '').toLowerCase() !== identity.node_pubkey_hex) {
      throw policyError('anti_sybil_identity_unavailable', 'Core did not return a valid identity verification result', 503);
    }
    return {identity, identityPubkeyHex: identity.node_pubkey_hex};
  }

  function stakeRequestFromBody(body, identity, operatorId, address) {
    const stake = body && typeof body.stake === 'object' && body.stake ? body.stake : {};
    const pick = (...keys) => {
      for (const k of keys) {
        if (stake[k] != null && String(stake[k]).trim() !== '') return stake[k];
        if (body[k] != null && String(body[k]).trim() !== '') return body[k];
      }
      return undefined;
    };
    const txRef = pick('tx_ref', 'stake_tx_ref', 'stakeTxRef');
    if (txRef == null) return null;
    const amountRaw = pick('amount_atoms', 'stake_amount_atoms', 'stakeAmountAtoms');
    const lockedRaw = pick('locked_until', 'stake_locked_until', 'stakeLockedUntil');
    const expiresRaw = pick('expires_at', 'stake_expires_at', 'stakeExpiresAt');
    const requiredRaw = pick('required_min_atoms', 'stake_required_min_atoms', 'stakeRequiredMinAtoms');
    const toNum = (v, fallback) => {
      if (v == null || v === '') return fallback;
      const n = Number(v);
      return Number.isFinite(n) ? n : fallback;
    };
    const bind = {
      chain_id: String(pick('bind_chain_id', 'stake_bind_chain_id') || '').trim(),
      network: String(pick('bind_network', 'stake_bind_network') || '').trim(),
      stake_outpoint: String(pick('stake_outpoint', 'bind_stake_outpoint') || '').trim(),
      script_pubkey_hex: String(pick('script_pubkey_hex', 'bind_script_pubkey_hex') || '').trim(),
      node_pubkey: String(pick('bind_node_pubkey', 'node_pubkey') || (identity && identity.node_pubkey_hex) || '').trim(),
      nonce_hex: String(pick('bind_nonce_hex', 'nonce_hex') || '').trim(),
      issued_at: toNum(pick('bind_issued_at'), 0),
      expires_at: toNum(pick('bind_expires_at', 'bind_expires_at_epoch'), 0),
      signature_hex: String(pick('bind_signature_hex', 'signature_hex') || '').trim(),
      stake_owner_pubkey_hex: String(pick('bind_stake_owner_pubkey_hex', 'stake_owner_pubkey_hex') || '').trim(),
    };
    const hasBind = !!(bind.stake_outpoint && bind.signature_hex && bind.nonce_hex);
    return {
      node_key: String((identity && identity.node_pubkey_hex) || body.worker_id || body.workerId || '').trim(),
      owner: String(operatorId || '').trim(),
      asset: String(pick('asset', 'stake_asset', 'stakeAsset') || 'PHX').trim(),
      amount_atoms: toNum(amountRaw, 0),
      tx_ref: String(txRef).trim(),
      locked_until: toNum(lockedRaw, 0),
      expires_at: toNum(expiresRaw, 0),
      required_min_atoms: toNum(requiredRaw, 1),
      chain_tip_hash: String(pick('chain_tip_hash', 'stake_chain_tip_hash', 'stakeChainTipHash') || '').trim(),
      bind: hasBind ? bind : null,
    };
  }

  async function verifyWorkerStake(body, coin, identity, operatorId, address) {
    const security = cfg.security_services || {};
    const enabled = security.enabled === true || security.enabled === 'true' || Number(security.enabled) === 1;
    const required = security.require_stake_verifier === true || security.require_stake_verifier === 'true' || Number(security.require_stake_verifier) === 1;
    if (!enabled || !required) return null;
    const request = stakeRequestFromBody(body, identity, operatorId, address);
    if (!request) {
      await recordSecurityAudit({
        event_type: 'ANTI_SYBIL_STAKE',
        actor: String(operatorId || 'unknown'),
        action: 'stake_verify',
        result: 'REJECTED',
        object: {reason: 'missing_stake_proof', worker_id: String(body.worker_id || body.workerId || ''), coin_id: coin ? coin.id : 1},
      }, true).catch(() => {});
      throw policyError('stake_verification_required', 'stake proof is required by security policy', 403);
    }
    try {
      const result = await verifyStake(cfg, request);
      const bindRequired = security.require_stake_ownership_binding === true || security.require_stake_ownership_binding === 'true' || Number(security.require_stake_ownership_binding) === 1;
      if (bindRequired && !request.bind) {
        throw new Error('stake ownership binding required by security policy');
      }
      let bindResult = null;
      if (request.bind) {
        bindResult = await verifyStakeBind(cfg, request.bind);
      }
      await recordSecurityAudit({
        event_type: 'ANTI_SYBIL_STAKE',
        actor: String(operatorId || 'unknown'),
        action: 'stake_verify',
        result: 'ACCEPTED',
        object: {
          worker_id: String(body.worker_id || body.workerId || ''),
          coin_id: coin ? coin.id : 1,
          node_key: request.node_key,
          tx_ref: request.tx_ref,
          decision: result.decision,
          authoritative: result.authoritative === true,
          bind_verified: bindResult ? bindResult.bound === true : false,
          bind_stake_outpoint: request.bind ? request.bind.stake_outpoint : undefined,
        },
      }, true);
      return {...result, bind: bindResult};
    } catch (err) {
      await recordSecurityAudit({
        event_type: 'ANTI_SYBIL_STAKE',
        actor: String(operatorId || 'unknown'),
        action: 'stake_verify',
        result: 'REJECTED',
        object: {
          worker_id: String(body.worker_id || body.workerId || ''),
          coin_id: coin ? coin.id : 1,
          node_key: request.node_key,
          tx_ref: request.tx_ref,
          reason: String(err && err.message || err).slice(0, 500),
        },
      }, true).catch(() => {});
      throw policyError('stake_verification_failed', `stake verification failed: ${err && err.message ? err.message : String(err)}`, 403);
    }
  }

  async function enforceWorkerRegistrationPolicy(body, coin, clientIp) {
    const rules = antiSybilPolicy();
    const sourcePrefix = endpointPrefix(clientIp);
    const workerId = String(body.worker_id || body.workerId || '').trim();
    const verifiedIdentity = await verifyRemoteWorkerIdentity(body, coin, clientIp, workerId, true);
    if (!rules) return {sourcePrefix, verifiedIdentity, operatorId: '', address: ''};
    const coinId = coin ? coin.id : 1;
    const existingResult = workerId && db.getPoiWorkerDetail ? db.getPoiWorkerDetail(coinId, workerId) : null;
    const existing = existingResult && existingResult.ok ? existingResult.worker : null;
    const operatorId = verifiedIdentity
      ? verifiedIdentity.identity.operator_pubkey_hex
      : String((existing && existing.operator_id) || body.operator_id || body.operatorId || '').trim();
    const address = verifiedIdentity
      ? verifiedIdentity.identity.wallet_address
      : String(body.address || body.wallet_address || body.walletAddress || (existing && existing.address) || '').trim();
    const limits = [
      ['max_nodes_per_operator', 'operator_count', operatorId, 'operator_id is required by the anti-sybil policy'],
      ['max_nodes_per_wallet', 'wallet_count', address, 'wallet address is required by the anti-sybil policy'],
      ['max_nodes_per_endpoint_prefix', 'endpoint_prefix_count', sourcePrefix, 'client endpoint prefix is unavailable'],
    ];
    const activeLimits = limits.filter(([key]) => rules[key] != null);
    if (activeLimits.some(([, , identity]) => !identity)) {
      const missing = activeLimits.find(([, , identity]) => !identity);
      throw policyError('anti_sybil_identity_missing', missing[3]);
    }
    if (activeLimits.length) {
      if (!db.getPoiWorkerPolicyCounts) {
        throw policyError('anti_sybil_policy_unavailable', 'worker policy counts are unavailable', 503);
      }
      const counts = db.getPoiWorkerPolicyCounts(coinId, {
        operatorId, address, sourcePrefix, excludeWorkerId: workerId,
      });
      if (rules.max_nodes_per_endpoint_prefix != null && counts.unknown_endpoint_prefix_count > 0) {
        throw policyError(
          'anti_sybil_endpoint_history_unknown',
          'cannot enforce endpoint-prefix limit until existing worker registrations have known prefixes',
          503
        );
      }
      for (const [limitKey, countKey, identity] of activeLimits) {
        if (counts[countKey] >= rules[limitKey]) {
          throw policyError(`anti_sybil_${limitKey}`, `${limitKey} exceeded for ${identity}`);
        }
      }
    }
    const stakeVerification = await verifyWorkerStake(
      body, coin,
      verifiedIdentity ? verifiedIdentity.identity : null,
      operatorId, address
    );
    await recordSecurityAudit({
      event_type: 'ANTI_SYBIL_ADMISSION',
      actor: String(operatorId || 'unknown'),
      action: 'register',
      result: 'ACCEPTED',
      object: {
        worker_id: workerId,
        coin_id: coinId,
        operator_id: operatorId,
        address,
        source_prefix: sourcePrefix,
        identity_pubkey_hex: verifiedIdentity ? verifiedIdentity.identityPubkeyHex : '',
        stake_verified: !!stakeVerification,
      },
    }, true);
    return {sourcePrefix, verifiedIdentity, operatorId, address, stakeVerification};
  }

  function workerPolicyError(res, error) {
    const status = Number(error && error.statusCode) || 400;
    return sendJson(res, status, {
      ok: false,
      error: error && error.message ? error.message : String(error),
      ...(error && error.code ? {code: error.code} : {}),
    });
  }

  // The measurement secret is shared with Core only. It is used to sign the
  // canonical attestation payload and is never logged or sent to the wallet.
  function measurementSharedSecret() {
    const v = cfg.verification && cfg.verification.measurement_shared_secret;
    if (v != null && String(v) !== '') return String(v);
    const fallback = cfg.verification && cfg.verification.session_shared_secret;
    return fallback == null ? '' : String(fallback);
  }

  function measurementSignature(canonical) {
    const inner = crypto.createHash('sha256').update(measurementSharedSecret(), 'utf8').digest('hex');
    return crypto.createHash('sha256').update(`${inner}|${canonical}`, 'utf8').digest('hex');
  }

  function coreResult(result, rejectionReason) {
    const ok = result === true || result === 'ok' || !!(result && (
      result.ok === true || result.accepted === true || result.status === 'accepted' || result.status === 'ok'
    ));
    const raw = result && (result.reason || result.error || result.message);
    return {
      ok,
      reason: raw ? String(raw) : (ok ? 'Core accepted the pool-verified throughput attestation.' : rejectionReason),
    };
  }

  async function recordSecurityAudit(input, required) {
    if (!securityAudit || !securityAudit.enabled) return null;
    try {
      if (required || securityAudit.required) return await securityAudit.recordRequired(input);
      return securityAudit.record(input);
    } catch (err) {
      if (required || securityAudit.required) throw err;
      logger.warn(`security audit record failed: ${err && err.message ? err.message : String(err)}`);
      return null;
    }
  }

  function securityAuditStatus() {
    return securityAudit && typeof securityAudit.status === 'function'
      ? securityAudit.status()
      : {enabled: false, required: false, pending: 0};
  }

  const antiSybilBlocked = new Map(); // workerId -> {until, reason}
  const ANTI_SYBIL_BLOCK_MS = 5 * 60 * 1000;
  function isAntiSybilReason(msg) {
    return /anti_sybil_rejected|operator_cap|endpoint_diversity|wallet_cap|endpoint_window_cap|suspended|quarantined|full_identity_required|collusion_/i.test(String(msg || ''));
  }
  function noteAntiSybilBlock(workerId, reason) {
    if (!workerId) return;
    const prev = antiSybilBlocked.get(String(workerId));
    const until = Date.now() + ANTI_SYBIL_BLOCK_MS;
    antiSybilBlocked.set(String(workerId), {until: prev && prev.until > until ? prev.until : until, reason: String(reason || 'anti_sybil_rejected')});
  }
  function antiSybilBlockReason(workerId) {
    if (!workerId) return null;
    const key = String(workerId);
    const rec = antiSybilBlocked.get(key);
    if (!rec) return null;
    if (rec.until <= Date.now()) { antiSybilBlocked.delete(key); return null; }
    return rec.reason || 'anti_sybil_rejected';
  }

  function coinRpcConfig() {
    const coin = activeCoinOf(runtime);
    return {coin, rpcCfg: {...cfg, network: coinRpc.networkFromCoin(coin, cfg.network)}};
  }

  async function attestMeasurement({workerId, downloadBytesPerSec, uploadBytesPerSec, sampleAtMs}) {
    try {
      const {coin, rpcCfg} = coinRpcConfig();
      if (!coin) return {ok: false, reason: 'No active coin is configured for Core attestation.'};
      const detail = db.getPoiWorkerDetail ? db.getPoiWorkerDetail(coin.id, workerId) : null;
      if (!detail || !detail.ok) return {ok: false, reason: 'Worker is not registered for the active coin.'};
      const rewardAddress = String((detail.worker && detail.worker.address) || '').trim();
      if (!rewardAddress) return {ok: false, reason: 'The worker has no registered reward address.'};
      const acceptedShares = Array.isArray(detail.shares) ? detail.shares.filter((s) => s && s.accepted) : [];
      const latestShare = acceptedShares.reduce(
        (a, s) => (!a || Number(s.ts || 0) > Number(a.ts || 0) ? s : a), null);
      const epoch = latestShare && latestShare.epoch != null ? Number(latestShare.epoch) : null;
      const evidenceHash = String(latestShare && (
        latestShare.evidence_hash_hex || latestShare.evidence_hash || latestShare.evidenceHashHex
      ) || '').trim().toLowerCase();
      if (!Number.isFinite(epoch)) return {ok: false, reason: 'No accepted PoI share epoch is available for this worker.'};
      if (!/^[0-9a-f]{64}$/.test(evidenceHash)) {
        return {ok: false, reason: 'No accepted PoI share evidence hash is available for this worker.'};
      }
      const canonical = `pool_measurement_v1|${workerId}|${epoch}|${rewardAddress}|${evidenceHash}|${downloadBytesPerSec}|${uploadBytesPerSec}|${sampleAtMs}`;
      const params = {
        worker_id: String(workerId),
        epoch,
        reward_address: rewardAddress,
        evidence_hash_hex: evidenceHash,
        download_bytes_per_sec: downloadBytesPerSec,
        upload_bytes_per_sec: uploadBytesPerSec,
        sample_at_ms: sampleAtMs,
        signature: measurementSignature(canonical),
      };
      const result = await rpcClient.callRpcAsync(rpcCfg, 'poi_measurement_attest', params);
      const cr = coreResult(result, 'Core rejected the pool-verified throughput attestation.');
      if (!cr.ok && isAntiSybilReason(cr.reason)) noteAntiSybilBlock(String(workerId), cr.reason);
      return cr;
    } catch (e) {
      return {ok: false, reason: `Core attestation unavailable: ${e && e.message ? e.message : String(e)}`};
    }
  }

  async function withdrawMeasurement({workerId}) {
    try {
      const {coin, rpcCfg} = coinRpcConfig();
      if (!coin) return {ok: false, reason: 'No active coin is configured for Core attestation.'};
      const canonical = `pool_measurement_withdraw_v1|${workerId}`;
      const params = {worker_id: String(workerId), signature: measurementSignature(canonical)};
      const result = await rpcClient.callRpcAsync(rpcCfg, 'poi_measurement_withdraw', params);
      return coreResult(result, 'Core rejected the measurement withdrawal.');
    } catch (e) {
      return {ok: false, reason: `Core measurement withdrawal unavailable: ${e && e.message ? e.message : String(e)}`};
    }
  }

  const speedtest = opts.speedtestHandler || createSpeedtestHandler({
    db, allowPrivateClients: allowPrivateSpeedtest, attestMeasurement, withdrawMeasurement,
  });

  // small in-memory cache for public/pool reads
  const cache = new Map(); // key -> {ts, value}
  const cacheGet = (key, ttlMs, fn) => {
    const nowTs = Date.now();
    const hit = cache.get(key);
    if (hit && (nowTs - hit.ts) < ttlMs) return hit.value;
    const value = fn();
    cache.set(key, {ts: nowTs, value});
    return value;
  };
  setInterval(() => {
    const t = Date.now();
    for (const [k, v] of cache) if (t - v.ts > 300000) cache.delete(k);
  }, 60000);

  // Public API rate limiting. Deliberately generous: one dashboard tab polls
  // roughly 20 times/minute, so 300/minute still allows many tabs per IP while
  // blocking abusive loops. SSE connections are capped separately.
  const apiRate = new Map(); // ip -> {count, first}
  function publicApiAllowed(ip) {
    const now = Date.now();
    let e = apiRate.get(ip);
    if (!e || now - e.first > 60000) { e = {count: 0, first: now}; }
    e.count += 1;
    apiRate.set(ip, e);
    return e.count <= 300;
  }
  setInterval(() => {
    const t = Date.now();
    for (const [k, v] of apiRate) if (t - v.first > 60000) apiRate.delete(k);
  }, 60000);

  // Monotonic sequence number for SSE snapshots. Clients discard older frames
  // when a reconnect delivers overlapping data.
  let sseSeq = 0;

  // Network hashrate comes from the node's getnetworkhashps RPC. PoI mode has
  // no PoW hashrate and PhantomX Core does not implement that method, so the
  // dashboard must not call it or present a fabricated value.
  const networkHashCache = new Map(); // coinId -> {ts, value}
  async function refreshNetworkHashrate(coin) {
    if (!coin) return null;
    const key = String(coin.id || 'primary');
    const hit = networkHashCache.get(key);
    if (hit && Date.now() - hit.ts < 5000) return hit.value;
    let value = null;
    if (!isPoiMode(coin)) {
      try {
        const rpcCfg = {...cfg, network: coinRpc.networkFromCoin(coin, cfg.network)};
        const raw = await rpc.callRpcAsync(rpcCfg, 'getnetworkhashps', {n: 120});
        const n = Number(raw);
        value = Number.isFinite(n) && n >= 0 ? n : null;
      } catch (_) {
        value = null;
      }
    }
    networkHashCache.set(key, {ts: Date.now(), value});
    return value;
  }
  function networkHashrateFor(coin) {
    const hit = networkHashCache.get(String(coin && coin.id || 'primary'));
    return hit ? hit.value : null;
  }
  { const coin = activeCoinOf(runtime); if (coin) void refreshNetworkHashrate(coin); }
  setInterval(() => { const coin = activeCoinOf(runtime); if (coin) void refreshNetworkHashrate(coin); }, 10000);

  // PoI Difficulty is display-only and lives entirely in the pool dashboard.
  // It is refreshed from Core getpoiinfo; a failed read immediately clears the
  // cached value so the UI never presents stale or locally computed data.
  let poiDifficultyFields = unavailablePoiDifficulty('Waiting for Core PoI information.');
  async function refreshPoiDifficulty() {
    const {coin, rpcCfg} = coinRpcConfig();
    if (!coin || !isPoiMode(coin)) {
      poiDifficultyFields = unavailablePoiDifficulty('PoI Difficulty is only available in PoI mode.');
      return;
    }
    try {
      const info = await rpcClient.callRpcAsync(rpcCfg, 'getpoiinfo', {});
      const value = Number(info && info.difficulty);
      if (!Number.isFinite(value) || value <= 0) {
        throw new Error('Core did not return a valid PoI difficulty');
      }
      const inputs = {};
      const baseMs = Number(info.blocktime_base_ms);
      const targetMs = Number(info.target_block_interval_ms);
      if (Number.isFinite(baseMs) && baseMs > 0) inputs.blocktime_base_ms = baseMs;
      if (Number.isFinite(targetMs) && targetMs > 0) inputs.target_block_interval_ms = targetMs;
      poiDifficultyFields = {
        poi_difficulty: value,
        poi_difficulty_display: value.toFixed(6),
        poi_difficulty_availability: 'available',
        poi_difficulty_source: 'core_getpoiinfo',
        poi_difficulty_formula: POI_DIFFICULTY_FORMULA,
        poi_difficulty_note: POI_DIFFICULTY_NOTE,
        poi_difficulty_inputs: Object.keys(inputs).length ? inputs : null,
        poi_difficulty_reason: null,
      };
    } catch (e) {
      poiDifficultyFields = unavailablePoiDifficulty(
        `Core PoI difficulty unavailable: ${e && e.message ? e.message : String(e)}`);
    }
  }
  void refreshPoiDifficulty();
  const poiDifficultyTimer = setInterval(() => { void refreshPoiDifficulty(); }, POI_DIFFICULTY_CACHE_MS);
  if (poiDifficultyTimer && typeof poiDifficultyTimer.unref === 'function') poiDifficultyTimer.unref();

  // A pool-authorized PhantomX block has no Stratum submitblock event. Sync
  // real finalized blocks from the node so Blocks/Payments pages never show an
  // empty table merely because the pool restarted after finalization.
  const poiBlockSync = opts.poiBlockSync || createPoiBlockSync({
    cfg, rpc: opts.rpc || rpc, db, finalizer: opts.poiBlockFinalizer || poiBlockFinalizer,
    state,
  });
  poiBlockSync.start(() => {
    const coin = activeCoinOf(runtime);
    return coin && isPoiMode(coin) ? coin : null;
  }, Number(cfg.poi_block_sync && cfg.poi_block_sync.interval_ms) || 10000);

  // Payouts run from this unified process. The calculator only distributes
  // matured, finalized pool blocks and pays registered reward addresses.
  if (!opts.payoutRunner) {
    try {
      payout.start(cfg, db, rpc, logger, payout.configuredInterval(cfg));
    } catch (e) {
      logger.error('payout', 'Failed to start payout cycle: %s', [e && e.message ? e.message : String(e)]);
    }
  } else if (opts.payoutRunner.start) {
    opts.payoutRunner.start();
  }

  const getSessionTimeoutMinutes = () => {
    const s = runtime.getSettings();
    return Number(s.session_timeout_minutes || 60);
  };
  let auth = new AuthManager(store, {sessionTimeoutMinutes: getSessionTimeoutMinutes()});
  function refreshAuthConfig() { auth = new AuthManager(store, {sessionTimeoutMinutes: getSessionTimeoutMinutes()}); }
  runtime.onChange(refreshAuthConfig);
  setInterval(() => { try { store.cleanupSessions(); } catch (_) {} }, 10 * 60 * 1000);

  function isPrimaryCoin(coin) {
    const st = snapshot();
    const sid = st.coin && st.coin.id != null ? String(st.coin.id) : null;
    const ssym = st.coin && st.coin.symbol ? String(st.coin.symbol).toUpperCase() : null;
    return (sid && String(coin.id) === sid) || (ssym && String(coin.symbol || '').toUpperCase() === ssym);
  }

  function formatUptime(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    if (d > 0) return `${d}d ${h}h ${m}m`;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  }

  function maskAddress(addr) {
    if (!addr) return addr;
    const s = String(addr);
    if (s.length <= 12) return s;
    return s.slice(0, 6) + '...' + s.slice(-4);
  }

  function vis(coin) { return Object.assign({publicMinerList:true,publicWalletAddress:true,publicWorkerName:true,publicPaymentHistory:false,publicBlockInformation:true}, coin && coin.public_visibility || {}); }

  function sanitizeMinerRow(row, coin) {
    const v = vis(coin);
    const r = {...row};
    if (!v.publicWalletAddress) r.address_masked = maskAddress(r.address), delete r.address;
    r.wallet = v.publicWalletAddress ? r.address : maskAddress(r.address);
    return r;
  }
  function sanitizeWorkerRow(row, coin) {
    const v = vis(coin);
    const r = {...row};
    // PoI rows carry declared capacity and contribution units, not PoW
    // hashrate/difficulty. Preserve those real fields through masking.
    if (r.poi_mode) {
      if (!v.publicWalletAddress) { r.address_masked = maskAddress(r.address); delete r.address; }
      r.wallet = v.publicWalletAddress ? r.address : r.address_masked;
      if (!v.publicWorkerName) r.worker_masked = 'worker-' + cryptoUtil.sha256Hex(String(r.worker || '')).slice(0, 6);
      r.worker_label = v.publicWorkerName ? (r.worker_label || r.worker || '(default)') : r.worker_masked;
      return r;
    }
    if (!v.publicWalletAddress) { r.address_masked = maskAddress(r.address); r.wallet = maskAddress(r.address); delete r.address; }
    else r.wallet = r.address;
    if (!v.publicWorkerName) { r.worker_masked = r.worker ? ('worker-' + cryptoUtil.sha256Hex(String(r.address||'')+':'+String(r.worker||'')).slice(0,6)) : 'default'; r.worker = null; }
    r.worker_label = v.publicWorkerName ? (r.worker || '(default)') : r.worker_masked;
    return r;
  }

  // SSE events must honour the same visibility rules as REST endpoints.
  function sanitizePublicEvent(evt) {
    if (!evt || typeof evt !== 'object') return evt;
    const out = {...evt};
    const coin = runtime.getCoinBySymbolOrId(out.coinId || out.coinSymbol);
    const v = vis(coin);
    if (!v.publicWalletAddress && out.address) out.address = maskAddress(out.address);
    if (!v.publicWorkerName && out.worker) out.worker = '(hidden)';
    return out;
  }

  // Block rewards are not part of getblocktemplate and older rows were stored
  // before this was tracked. Fill them from the node on read, cache briefly,
  function unwrapRpcValue(value, keys = []) {
    if (value == null || typeof value !== 'object' || Array.isArray(value)) return value;
    for (const key of keys) {
      if (value[key] != null) return value[key];
    }
    const values = Object.values(value);
    return values.length === 1 ? values[0] : value;
  }

  // and persist so later requests are cheap. Confirmations are derived from
  // the live tip instead of a cached getblock response.
  const blockMetaCache = new Map();
  const blockHeightCache = new Map();
  async function networkHeightFor(coin) {
    const key = String(coin && coin.id || 'primary');
    const hit = blockHeightCache.get(key);
    if (hit && Date.now() - hit.ts < 5000) return hit.value;
    let value = null;
    try {
      if (isPrimaryCoin(coin)) {
        const st = snapshot();
        if (st.network && st.network.height != null) value = Number(st.network.height);
      }
      if (value == null) {
        const rpcCfg = {...cfg, network: coinRpc.networkFromCoin(coin, cfg.network)};
        value = Number(unwrapRpcValue(await rpc.callRpcAsync(rpcCfg, 'getblockcount', {}),
          ['block_count', 'count', 'height']));
      }
    } catch (_) {
      value = null;
    }
    blockHeightCache.set(key, {ts: Date.now(), value: Number.isFinite(value) ? value : null});
    return Number.isFinite(value) ? value : null;
  }
  async function fetchBlockMeta(coin, row) {
    let hash = row.hash;
    const cacheKeyFor = (h) => `${coin && coin.id || db.primaryCoin.id}:${h}`;
    const cached = blockMetaCache.get(cacheKeyFor(hash));
    if (cached && Date.now() - cached.ts < 10000) return cached;
    const rpcCfg = {...cfg, network: coinRpc.networkFromCoin(coin, cfg.network)};
    let info;
    try {
      // Core expects the named `hash` param; positional arrays are ignored.
      info = await rpc.callRpcAsync(rpcCfg, 'getblock', {hash});
    } catch (e) {
      // Historical rows stored a double-SHA256 hash before we learned that
      // PhantomX uses HashPHR for block hashes. Recover the canonical hash
      // by height and repair the row.
      if (!row.height) throw e;
      const canonicalResult = await rpc.callRpcAsync(rpcCfg, 'getblockhash', {height: row.height});
      const canonical = unwrapRpcValue(canonicalResult, ['blockhash', 'hash']);
      if (!canonical || canonical === hash) throw e;
      db.updateBlockHash(coin && coin.id, row.height, canonical);
      row.hash = canonical;
      hash = canonical;
      info = await rpc.callRpcAsync(rpcCfg, 'getblock', {hash: canonical});
    }
    const height = Number(info && info.height) || Number(row.height) || 0;
    // PhantomX getblock returns raw block data, not verbose coinbase outputs.
    // Read the authoritative split from getblockreward with a named param.
    let reward = null;
    if (height > 0) {
      try {
        const rewardInfo = await rpc.callRpcAsync(rpcCfg, 'getblockreward', {height});
        const source = rewardInfo && (rewardInfo.result || rewardInfo);
        const poiAtoms = Number(source && source.poi_atoms);
        const verifierAtoms = Number(source && source.verifier_atoms);
        if (Number.isFinite(poiAtoms) && Number.isFinite(verifierAtoms)) {
          reward = (poiAtoms + verifierAtoms) / 1e8;
        }
      } catch (_) {
        reward = null;
      }
    }
    if (reward == null) reward = block.rewardFromVerboseBlock(info);
    const tip = await networkHeightFor(coin);
    const confirmations = tip != null && height > 0
      ? Math.max(0, tip - height + 1)
      : (Number(info && info.confirmations) || 0);
    const meta = {
      ts: Date.now(),
      hash,
      reward,
      confirmations,
    };
    blockMetaCache.set(cacheKeyFor(hash), meta);
    if (meta.reward != null) db.updateBlockChainData(coin && coin.id, hash, meta.reward, meta.confirmations);
    return meta;
  }

  async function enrichBlockRows(coin, rows) {
    if (!Array.isArray(rows) || !rows.length) return rows || [];
    const tip = await networkHeightFor(coin);
    return Promise.all(rows.map(async (b) => {
      let out = b;
      const poiFinalized = !!(b && (b.finality_status || b.bft_role));
      const needsReward = !poiFinalized && b && b.hash && (b.reward == null || Number(b.reward) === 0);
      if (needsReward) {
        try {
          const meta = await fetchBlockMeta(coin, b);
          out = {...out, hash: meta.hash || out.hash, reward: meta.reward != null ? meta.reward : out.reward};
        } catch (_) {}
      }
      if (out && out.status === 'accepted' && tip != null) {
        const liveConf = block.confirmationsAtHeight(out.height, tip);
        if (liveConf > 0) out = {...out, confirmations: liveConf};
      }
      return out;
    }));
  }

  function buildCoinPublic(coin, opts = {}) {
    const st = snapshot();
    const primary = isPrimaryCoin(coin);
    const coinStats = cacheGet(`coinstats:${coin.id}`, 5000, () => {
      try { return db.getCoinDashboardStats ? db.getCoinDashboardStats(coin.id) : db.getOverview(coin.id); } catch (_) { return db.getOverview(coin.id); }
    });
    const fee = runtime.getEffectiveFee(coin.id);
    const network = primary ? (st.network || {}) : {};
    const live = primary ? {stratum: st.stratum || {}, rpc: st.rpc || {}, algorithmReady: !!st.algorithmReady} : {stratum: {ok:false}, rpc: {ok:false}, algorithmReady: null};
    const poiMode = isPoiMode(coin);
    const poi = poiMode && db.getPoiPoolStats ? db.getPoiPoolStats(coin.id, null) : null;
    const poolSize = poiMode && db.getPoiPoolSize ? db.getPoiPoolSize(coin.id) : null;
    const rates = poiRatesForCoin(coin);
    const payout = poiMode ? null : derivePayoutMetrics(coin, network.difficulty, coinStats);
    const uptimeSec = uptimeSecFn();
    const info = {
      id: coin.id, name: coin.name, symbol: coin.symbol, logo: coin.logo || '', algorithm: coin.algorithm || 'PHR-256-YP',
      enabled: !!coin.enabled, status: coin.enabled ? (primary ? 'active' : 'configured') : 'disabled',
      fee_percent: fee, fee_enabled: coin.fee_enabled !== false,
      pool_address: coin.pool_address || '', pool_port: coin.pool_port || cfg.stratum && cfg.stratum.port || null,
      stratum_host: coin.stratum_host || cfg.stratum && cfg.stratum.host || '0.0.0.0',
      min_payout: coin.min_payout != null ? coin.min_payout : null,
      explorer_url: coin.explorer_url || '',
      uptime: uptimeSec, uptime_human: formatUptime(uptimeSec),
      primary,
    };
    const stats = {
      pool_hashrate: poiMode ? null : (primary ? (st.pool && st.pool.hashrate || 0) : (coinStats.hashrate || 0)),
      pool_hashrate_avg_24h: poiMode ? null : (primary ? (st.pool && (st.pool.hashrate_avg_24h || st.pool.hashrate) || coinStats.hashrate_avg_24h || null) : (coinStats.hashrate_avg_24h || null)),
      pool_hashrate_highest: coinStats.hashrate_highest != null ? coinStats.hashrate_highest : null,
      active_miners: coinStats.miners != null ? coinStats.miners : null,
      active_workers: coinStats.workers != null ? coinStats.workers : null,
      total_shares_24h: (coinStats.valid_shares_24h||0) + (coinStats.invalid_shares_24h||0) + (coinStats.stale_shares_24h||0),
      valid_shares: coinStats.valid_shares_24h != null ? coinStats.valid_shares_24h : (coinStats.accepted != null ? coinStats.accepted : null),
      invalid_shares: coinStats.invalid_shares_24h != null ? coinStats.invalid_shares_24h : (coinStats.rejected != null ? coinStats.rejected : null),
      stale_shares: coinStats.stale_shares_24h != null ? coinStats.stale_shares_24h : (coinStats.stale != null ? coinStats.stale : null),
      blocks_found: coinStats.blocksFound != null ? coinStats.blocksFound : null,
      // Real node RPC value (getnetworkhashps). null means the RPC was unavailable.
      network_hashrate: poiMode ? null : (primary ? networkHashrateFor(coin) : null),
      hashrate_availability: poiMode ? 'not_available' : 'available',
      shares_per_second: poiMode ? null : (coinStats.valid_shares_24h != null
        ? Number(coinStats.valid_shares_24h) / 86400
        : (coinStats.accepted != null ? Number(coinStats.accepted) / 86400 : null)),
      network_difficulty: poiMode ? null : (network.difficulty != null ? network.difficulty : null),
      block_height: network.height != null ? network.height : null,
      last_block: coinStats.last_block || (primary ? st.lastBlock : null) || null,
      pool_luck: poiMode ? {status: 'PoI mode', reason: 'Pool luck is not used in Proof of Internet. Rewards are based on validated internet contributions per epoch.', category: 'PoI'} : payout.pool_luck,
      estimated_rewards: poiMode ? {status: 'PoI epoch rewards', reason: 'Base split 90% PoI contributors / 10% verifiers. The pool fee is configured by the operator and deducted from the PoI share.', split: {poi_contributors_percent: 90, verifier_base_percent: 10, pool_fee_configurable: true}} : payout.estimated_rewards,
      poi_workers: poi ? (poi.totals && poi.totals.workers || 0) : null,
      poi_shares: poi ? (poi.totals && poi.totals.shares || 0) : null,
      poi_units: poi ? (poi.totals && poi.totals.units || 0) : null,
      pool_size_bytes: poolSize ? poolSize.pool_size_bytes : null,
      ...networkRateFields(rates),
      ...(poiMode ? poiCapacityFields(coin.id) : emptyPoiCapacityFields()),
      ...(poiMode ? poiEffortFields(coin) : {}),
      ...(poiMode ? poiDifficultyFields : unavailablePoiDifficulty('PoI Difficulty is only available in PoI mode.')),
    };
    const tabs = ['overview'];
    const v = vis(coin);
    if (v.publicMinerList) tabs.push('miners');
    tabs.push('workers'); // worker monitoring (respects publicWorkerName masking)
    if (v.publicBlockInformation) tabs.push('blocks');
    if (v.publicPaymentHistory) tabs.push('payments');
    return {ok:true, mode: poiMode ? 'proof_of_internet' : 'pow', coin: info, stats, live, tabs, visibility: v, poi, pool_size: poolSize, poi_rate_stats: rates, anti_sybil: state.antiSybil || null, ts: Date.now()};
  }

  // A miner's recorded share weight is the stratum difficulty sent by the
  // pool. shareLimit() divides that value by 65536 twice, so one unit of share
  // weight is equivalent to 1 / 2^32 of network difficulty. Converting with the
  // same scale keeps luck/estimates compatible with the algorithm used by the
  // pool instead of comparing unrelated difficulty units.
  const SHARE_DIFF_SCALE = 65536 * 65536;
  const LUCK_ROUNDS = 25;

  function acceptedRoundBlocks(coinId, limit = LUCK_ROUNDS) {
    const r = db.queryBlocks ? db.queryBlocks(coinId, {limit: 200, offset: 0}) : {blocks: db.getBlocks(200)};
    const seen = new Set();
    return (r.blocks || [])
      .filter((b) => b && b.status === 'accepted' && Number(b.height) > 0 && Number(b.ts) > 0)
      .sort((a, b) => Number(b.ts) - Number(a.ts))
      .filter((b) => {
        const h = Number(b.height);
        if (seen.has(h)) return false;
        seen.add(h); return true;
      })
      .slice(0, limit);
  }

  function averageBlockTimeSec(blocks) {
    const times = blocks.map((b) => Number(b.ts)).filter(Number.isFinite).sort((a, b) => b - a);
    const gaps = [];
    for (let i = 1; i < times.length; i++) {
      const gap = times[i - 1] - times[i];
      if (gap > 0 && gap < 86400000) gaps.push(gap);
    }
    if (!gaps.length) return null;
    return gaps.reduce((a, b) => a + b, 0) / gaps.length / 1000;
  }

  function computePoolLuck(coinId, networkDifficulty, blocks) {
    const nd = Number(networkDifficulty);
    const base = {
      value: null, category: null, status: 'Insufficient data', reason: null,
      rounds: 0, actual_work: null, expected_work_per_block: null,
      share_difficulty_scale: SHARE_DIFF_SCALE, network_difficulty: Number.isFinite(nd) && nd > 0 ? nd : null,
    };
    if (!blocks.length) return {...base, status: 'Waiting for first block', reason: 'No accepted pool block recorded yet'};
    if (!Number.isFinite(nd) || nd <= 0) return {...base, reason: 'Network difficulty unavailable'};
    const expectedWork = nd * SHARE_DIFF_SCALE;
    if (!Number.isFinite(expectedWork) || expectedWork <= 0) return {...base, reason: 'Expected share work unavailable'};
    const shareStats = db.getRoundShareStats ? db.getRoundShareStats(coinId, blocks.map((b) => ({height: b.height, ts: b.ts}))) : new Map();
    const rounds = blocks
      .map((b) => ({block: b, work: shareStats.get(Number(b.height)) || {work: 0, shares: 0}}))
      .filter((r) => r.work.shares > 0 && r.work.work > 0);
    if (!rounds.length) return {...base, reason: 'No shares linked to completed rounds'};
    const actualWork = rounds.reduce((sum, r) => sum + Number(r.work.work || 0), 0);
    const actualShares = rounds.reduce((sum, r) => sum + Number(r.work.shares || 0), 0);
    if (!(actualWork > 0) || !(actualShares > 0)) return {...base, reason: 'Round share work is zero'};
    const averageShareWork = actualWork / actualShares;
    const averageShareDifficulty = averageShareWork / SHARE_DIFF_SCALE;
    const expectedShares = expectedWork / averageShareWork;
    const value = (actualWork / (expectedWork * rounds.length)) * 100;
    const category = value < 95 ? 'Below Expected' : value > 105 ? 'Above Expected' : 'Normal';
    return {
      ...base, value, category, status: 'ok', rounds: rounds.length,
      actual_shares: actualShares, expected_shares: expectedShares,
      average_share_difficulty: averageShareDifficulty,
      actual_work: actualWork, expected_work_per_block: expectedWork,
    };
  }

  function computeRewardEstimate(coin, networkDifficulty, networkHashrate, ov, blocks) {
    const cid = coin && coin.id || (db.primaryCoin && db.primaryCoin.id);
    const scheme = String((cfg.rewards && cfg.rewards.scheme) || 'PROP').toUpperCase();
    const symbol = coin && coin.symbol ? String(coin.symbol) : (db.primaryCoin && db.primaryCoin.symbol) || null;
    const feeEnabled = !coin || coin.fee_enabled !== false;
    const configuredFee = feeEnabled && coin ? Number(runtime.getEffectiveFee(coin.id)) || 0 : 0;
    const feePercent = scheme === 'SOLO' ? 0 : configuredFee;
    const blockRewardBlock = blocks.find((b) => b.reward != null && Number(b.reward) > 0);
    const blockReward = blockRewardBlock ? Number(blockRewardBlock.reward) : null;
    const miners = Number(ov && (ov.miners != null ? ov.miners : ov.active_miners));
    const poolHashrate = Number(ov && (ov.hashrate != null ? ov.hashrate : (state.pool && state.pool.hashrate)));
    const avgSec = averageBlockTimeSec(blocks);
    const base = {
      status: 'Insufficient data', reason: null, coin_symbol: symbol, scheme,
      fee_percent: feePercent, block_reward: blockReward,
      avg_block_time_sec: Number.isFinite(avgSec) && avgSec > 0 ? avgSec : null,
      expected_blocks_per_day: null, miner_hashrate: null, pool_hashrate: Number.isFinite(poolHashrate) && poolHashrate > 0 ? poolHashrate : null,
      miner_share: null, per_block: null, per_day: null,
      payout_window_shares: null, payout_window_work: null, payout_window_miners: null,
      basis: 'average active miner',
    };
    const fail = (status, reason) => ({...base, status, reason});
    if (!blocks.length) return fail('Waiting for first block', 'No accepted pool block recorded yet');
    if (blockReward == null) return fail('Block reward unavailable', 'Accepted block has no recorded reward');
    if (!Number.isFinite(avgSec) || avgSec <= 0) return fail('Insufficient block history', 'At least two accepted blocks are required');
    if (!Number.isFinite(miners) || miners <= 0) return fail('No active miners', 'No miner is currently active');
    if (!Number.isFinite(poolHashrate) || poolHashrate <= 0) return fail('Pool hashrate unavailable', 'Pool hashrate has not been measured');

    const expectedBlocksPerDay = 86400 / avgSec;
    let minerHashrate = poolHashrate / miners;
    const netFactor = 1 - feePercent / 100;
    let minerShare;

    if (scheme === 'SOLO') {
      // getnetworkhashps and the share-derived pool hashrate can use different
      // effective scales on regtest. Never present a >100% block probability:
      // fall back to the difficulty-implied network rate, then cap at 1 and
      // label the cap so the UI stays honest instead of promising income.
      const nh = Number(networkHashrate);
      const impliedNh = Number(networkDifficulty) > 0
        ? (Number(networkDifficulty) * SHARE_DIFF_SCALE) / avgSec
        : null;
      const denominator = Number.isFinite(nh) && nh > 0 ? nh : impliedNh;
      if (!Number.isFinite(denominator) || denominator <= 0) {
        return fail('Network hashrate unavailable', 'Node getnetworkhashps and difficulty both returned no usable value');
      }
      const rawShare = minerHashrate / denominator;
      const probabilityCapped = rawShare > 1;
      minerShare = Math.min(1, Math.max(0, rawShare));
      const expectedSoloBlocksPerDay = expectedBlocksPerDay * minerShare;
      return {
        ...base, status: 'ok', reason: null, miner_hashrate: minerHashrate, miner_share: minerShare,
        expected_blocks_per_day: expectedSoloBlocksPerDay,
        per_block: blockReward * netFactor,
        per_day: expectedSoloBlocksPerDay * blockReward * netFactor,
        network_hashrate_used: denominator,
        probability_capped: probabilityCapped,
        basis: probabilityCapped
          ? 'solo probability capped at 100% (RPC hashrate below pool estimate)'
          : 'solo block probability (not guaranteed)',
      };
    }

    let payoutWindow = null;
    if (scheme === 'PPLNS') {
      const nd = Number(networkDifficulty);
      if (!Number.isFinite(nd) || nd <= 0) return fail('Network difficulty unavailable', 'Cannot size the PPLNS share window');
      const windowMultiplier = Number(cfg.rewards && cfg.rewards.pplns_window) || 2;
      const targetWork = nd * SHARE_DIFF_SCALE * windowMultiplier;
      payoutWindow = db.getPayoutWindowStats ? db.getPayoutWindowStats(cid, targetWork) : null;
      if (!payoutWindow || !payoutWindow.shares || payoutWindow.work <= 0) {
        return fail('Insufficient data', 'PPLNS window has no recorded valid shares');
      }
      // PPLNS pays from the last N multiples of network difficulty. The public
      // card has no wallet context, so it reports the average address that
      // actually contributed to that window instead of lifetime shares.
      const contributions = Object.values(payoutWindow.by_address || {})
        .map((w) => Number(w) || 0)
        .filter((w) => w > 0)
        .sort((a, b) => a - b);
      const windowMiners = contributions.length || miners;
      const totalWindowWork = Number(payoutWindow.work) || 0;
      minerHashrate = poolHashrate / windowMiners;
      // No wallet context on the public card: report the average contributor.
      // The top contributor's real work fraction is exposed so the weighting is
      // auditable instead of being silently replaced by lifetime shares.
      minerShare = windowMiners > 0 ? 1 / windowMiners : 0;
      base.payout_window_miners = windowMiners;
      base.payout_window_top_share = totalWindowWork > 0 && contributions.length
        ? contributions[contributions.length - 1] / totalWindowWork
        : null;
      base.payout_window_share_basis = 'per-address recorded work';
      base.basis = 'average contributor in PPLNS window';
    } else {
      minerShare = minerHashrate / poolHashrate;
      if (scheme === 'PPS') base.basis = 'PPS expected share value';
    }

    return {
      ...base, status: 'ok', reason: null,
      miner_hashrate: minerHashrate, miner_share: minerShare,
      expected_blocks_per_day: expectedBlocksPerDay,
      per_block: minerShare * blockReward * netFactor,
      per_day: minerShare * expectedBlocksPerDay * blockReward * netFactor,
      payout_window_shares: payoutWindow ? payoutWindow.shares : null,
      payout_window_work: payoutWindow ? payoutWindow.work : null,
    };
  }

  function derivePayoutMetrics(coin, networkDifficulty, ov) {
    const cid = coin && coin.id || (db.primaryCoin && db.primaryCoin.id) || 'primary';
    return cacheGet(`payout:${cid}`, 3000, () => {
      const blocks = acceptedRoundBlocks(cid, LUCK_ROUNDS);
      return {
        pool_luck: computePoolLuck(cid, networkDifficulty, blocks),
        estimated_rewards: computeRewardEstimate(coin, networkDifficulty, networkHashrateFor(coin), ov || {}, blocks),
      };
    });
  }

  function uptimeSecFn() { return Math.floor((Date.now() - state.startedAt) / 1000); }

  function sessionSharedSecret() {
    const v = cfg.verification && cfg.verification.session_shared_secret;
    return v == null || v === '' ? 'local-dev-session-secret' : String(v);
  }

  // Contribution metrics use rolling windows only. Cumulative totals remain
  // accounting data (cumulative_units_as_speed=false by default).
  function poiRateConfig() {
    const m = cfg.metrics || {};
    // network_rate_window_seconds is accepted as a fallback alias so a config
    // that only sets the network window still controls the rolling window.
    const window = Math.max(1, Number(m.poi_rate_window_seconds) || Number(m.network_rate_window_seconds) || 300);
    const shareWindow = Math.max(1, Number(m.share_rate_window_seconds) || window);
    const targetInterval = Math.max(1, Number(m.target_block_interval_seconds) || 60);
    return {
      window,
      shareWindow,
      targetInterval,
      rateEnabled: m.network_poi_rate_enabled !== false,
      targetEnabled: m.network_poi_target_enabled !== false,
    };
  }

  // A pool-authorized PhantomX block has no Stratum submitblock event. Record
  // it from the real finalized binding so Blocks/Payments pages use chain data,
  // and never invent a PoW finder or include the disabled chain subsidy.
  async function recordFinalizedPoiBlock(coin, finality) {
    if (!finality || finality.status !== 'finalized' || !finality.block_hash || !finality.height) return null;
    try {
      const height = Number(finality.height) || 0;
      const rpcCfg = {...cfg, network: coinRpc.networkFromCoin(coin, cfg.network)};
      const rewardInfo = await rpc.callRpcAsync(rpcCfg, 'getblockreward', {height}).catch(() => null);
      const source = rewardInfo && (rewardInfo.result || rewardInfo);
      const atomsOf = (key) => source && source[key] != null && Number.isFinite(Number(source[key])) ? Number(source[key]) : null;
      const poiAtoms = atomsOf('poi_atoms');
      const verifierAtoms = atomsOf('verifier_atoms');
      const atoms = poiAtoms != null && verifierAtoms != null ? poiAtoms + verifierAtoms : null;
      return db.recordPoiBlock({
        coinId: coin ? coin.id : 1,
        coinSymbol: coin ? coin.symbol : '',
        hash: finality.block_hash,
        height,
        address: finality.reward_address || null,
        worker: finality.worker_id || '',
        reward: atoms != null ? atoms / 1e8 : null,
        status: 'accepted',
        finality_status: finality.finality_status || 'finalized',
        bft_role: 'finalization_only',
      });
    } catch (e) {
      return {ok: false, error: e && e.message ? e.message : String(e)};
    }
  }

  function poiRatesForCoin(coin) {
    const cid = coin ? coin.id : 1;
    const m = poiRateConfig();
    const fallback = {
      ok: false, by_worker: [], window_seconds: m.window,
      share_rate_window_seconds: m.shareWindow,
      target_block_interval_seconds: m.targetInterval,
      network_poi_rate: 0, network_poi_target: 1, network_share_rate: 0,
      cumulative_units: 0, cumulative_shares: 0,
    };
    const stats = db.getPoiRateStats
      ? db.getPoiRateStats(cid, m.window, {shareRateWindowSeconds: m.shareWindow, targetBlockIntervalSeconds: m.targetInterval})
      : fallback;
    return {
      ...stats,
      network_poi_rate: m.rateEnabled ? (Number(stats.network_poi_rate) || 0) : null,
      network_poi_target: m.targetEnabled ? (Number(stats.network_poi_target) || 0) : null,
    };
  }

  // Effort is elapsed time divided by the configured target block interval.
  // It can exceed 100%; a block found at 90s of a 100s target is 90% effort,
  // and one found at 110s is 110%. Values stay unavailable until real pool
  // blocks with timestamps exist.
  function poiEffortFields(coin) {
    const targetSeconds = poiRateConfig().targetInterval;
    const blocks = db.getBlocks ? db.getBlocks(5, coin ? coin.id : 1) : [];
    const rows = blocks.filter((b) => {
      const st = String(b.status || '').toLowerCase();
      const finalized = b.finality_status || b.bft_role;
      return finalized && (st === 'accepted' || st === 'confirmed');
    });
    const tsOf = (b) => b ? Number(b.ts != null ? b.ts : (b.time != null ? b.time : b.created_at)) || null : null;
    const last = rows[0] || null;
    const previous = rows[1] || null;
    const lastTs = tsOf(last);
    const previousTs = tsOf(previous);
    const currentSeconds = lastTs != null ? Math.max(0, Date.now() - lastTs) / 1000 : null;
    const roundSeconds = lastTs != null && previousTs != null ? Math.max(0, lastTs - previousTs) / 1000 : null;
    return {
      effort: {
        status: lastTs != null ? 'ok' : 'not_available',
        target_block_interval_seconds: targetSeconds,
        current_elapsed_seconds: currentSeconds,
        current_percent: currentSeconds != null ? (currentSeconds / targetSeconds) * 100 : null,
        last_round_seconds: roundSeconds,
        last_round_percent: roundSeconds != null ? (roundSeconds / targetSeconds) * 100 : null,
        last_block_height: last && last.height != null ? Number(last.height) : null,
        last_block_hash: last && (last.hash || last.pow_hash) || null,
        previous_block_height: previous && previous.height != null ? Number(previous.height) : null,
        reason: lastTs != null ? null : 'No finalized pool block with a recorded time is available',
      },
    };
  }

  function emptyPoiCapacityFields() {
    return {
      poi_power_bytes_per_sec: null, poi_power_display: 'not_available',
      poi_measured_download_bytes_per_sec: null, poi_measured_upload_bytes_per_sec: null,
      poi_power_bytes: null, poi_threshold_bytes: 'not_available', poi_bandwidth_mib_s: null,
      declared_capacity_bytes: null, capacity_source: 'pool_verified_throughput',
      poi_measured_download_mbps: null, poi_measured_upload_mbps: null,
      poi_measured_rtt_ms: null, poi_measured_jitter_ms: null,
      poi_network_measured_download_mbps: null, poi_network_measured_upload_mbps: null,
      poi_measurement_ts: null, poi_measurement_status: 'not_available',
      poi_capacity_check: 'not_available', poi_capacity_warning: '',
      poi_measurement_reason: 'No verified pool-observed measurement is available.',
      poi_measurement_note: 'PoI Power is the aggregate verified pool-observed throughput; declared capacity is configuration only. Authorization and rewards are unchanged.',
    };
  }

  // Our own PoI vocabulary, in binary byte units:
  // PoI Power = aggregate effective throughput of online workers with a fresh,
  // complete pool-observed measurement. The effective rate of each worker is
  // min(download, upload), computed from pool-counted bytes and duration.
  // Declared capacity stays configuration-only under declared_capacity_bytes.
  function poiCapacityFields(coinId) {
    const list = db.listPoiWorkers ? db.listPoiWorkers(coinId, {limit: 500}) : null;
    const workers = list && Array.isArray(list.workers) ? list.workers : [];
    const online = workers.filter(w => w.status === 'online');
    const declared = online.reduce((sum, w) => sum + Number(w.capacity_bytes || 0), 0);
    const verified = online.map((w) => {
      const ts = Number(w && w.measurement_ts || 0);
      const durationMs = Number(w && w.measured_duration_ms || 0);
      const dlBytes = Number(w && w.measured_bytes_download || 0);
      const ulBytes = Number(w && w.measured_bytes_upload || 0);
      if (String(w && w.measurement_status || '') !== 'measured' ||
          !(ts > 0 && Date.now() - ts <= MEASUREMENT_FRESH_MS) ||
          !(durationMs > 0) || !(dlBytes > 0) || !(ulBytes > 0)) return null;
      const dl = Math.round(dlBytes * 1000 / durationMs);
      const ul = Math.round(ulBytes * 1000 / durationMs);
      if (!(dl > 0) || !(ul > 0)) return null;
      return {worker: w, ts, dl, ul, effective: Math.min(dl, ul)};
    }).filter(Boolean);
    const downloadBps = verified.reduce((sum, v) => sum + v.dl, 0);
    const uploadBps = verified.reduce((sum, v) => sum + v.ul, 0);
    const power = verified.reduce((sum, v) => sum + v.effective, 0);
    const latest = verified.reduce((a, v) => (!a || v.ts > a.ts ? v : a), null);
    const rtt = latest ? Number(latest.worker.measured_rtt_ms ?? -1) : -1;
    const jitter = latest ? Number(latest.worker.measured_jitter_ms ?? -1) : -1;
    const checkResult = latest ? (latest.worker.declaration_status ||
      (db.declarationStatus ? db.declarationStatus(Number(latest.worker.declared_mbps || 0), Math.max(latest.dl, latest.ul) / 1e6) : 'not_available')) : null;
    const check = checkResult && typeof checkResult === 'object' ? checkResult.status : (checkResult || 'not_available');
    const warning = checkResult && typeof checkResult === 'object' ? checkResult.warning : (latest && latest.worker.declaration_warning || '');
    const reason = !online.length
      ? 'No active pool worker has a verified measurement.'
      : !verified.length
        ? 'No active worker has a complete pool-observed measurement within the freshness window.'
        : '';
    const hasVerified = power > 0;
    return {
      // Active worker counts come from the same registry as declared capacity.
      // Core session/session-participant counters are not substituted here.
      active_miners: online.length,
      active_workers: online.length,
      poi_active_workers: online.length,
      poi_total_workers: workers.length,
      active_workers_source: 'pool_worker_registry',
      capacity_source: 'pool_verified_throughput',
      declared_capacity_bytes: declared > 0 ? declared : null,
      poi_power_bytes_per_sec: hasVerified ? power : null,
      poi_power_display: hasVerified ? formatBinaryRate(power) : 'not_available',
      poi_measured_download_bytes_per_sec: downloadBps > 0 ? downloadBps : null,
      poi_measured_upload_bytes_per_sec: uploadBps > 0 ? uploadBps : null,
      // Compatibility alias carries the verified effective rate. A protocol
      // threshold is not defined, so it is never presented as a live value.
      poi_power_bytes: hasVerified ? power : null,
      poi_threshold_bytes: 'not_available',
      poi_bandwidth_mib_s: hasVerified ? Number((power / (1024 * 1024)).toFixed(3)) : null,
      poi_measured_download_mbps: downloadBps > 0 ? Number((downloadBps * 8 / 1e6).toFixed(3)) : null,
      poi_measured_upload_mbps: uploadBps > 0 ? Number((uploadBps * 8 / 1e6).toFixed(3)) : null,
      poi_measured_rtt_ms: rtt >= 0 ? rtt : null,
      poi_measured_jitter_ms: jitter >= 0 ? jitter : null,
      poi_network_measured_download_mbps: downloadBps > 0 ? Number((downloadBps * 8 / 1e6).toFixed(3)) : null,
      poi_network_measured_upload_mbps: uploadBps > 0 ? Number((uploadBps * 8 / 1e6).toFixed(3)) : null,
      poi_measurement_ts: latest ? latest.ts : null,
      poi_measurement_status: hasVerified ? 'verified' : 'not_available',
      poi_capacity_check: check,
      poi_capacity_warning: hasVerified ? warning : '',
      poi_measurement_reason: reason,
      poi_measurement_note: 'PoI Power is the aggregate verified pool-observed throughput; declared capacity is configuration only. Authorization and rewards are unchanged.',
    };
  }

  function poiRateFields(workerId, rates) {
    const wanted = workerId != null && String(workerId) !== '';
    const r = wanted ? (rates.by_worker || []).find(x => String(x.worker_id) === String(workerId)) : null;
    return {
      window_seconds: rates.window_seconds,
      poi_rate: wanted ? (r ? r.rate_units : 0) : (rates.network_poi_rate || 0),
      share_rate: wanted ? (r ? r.share_rate : 0) : (rates.network_share_rate || 0),
      network_poi_rate: rates.network_poi_rate,
      network_poi_target: rates.network_poi_target,
      network_share_rate: rates.network_share_rate,
      cumulative_units: wanted ? (r ? r.cumulative_units : 0) : (rates.cumulative_units || 0),
      cumulative_shares: wanted ? (r ? r.cumulative_shares : 0) : (rates.cumulative_shares || 0),
    };
  }

  function networkRateFields(rates, {includeCumulative = false} = {}) {
    const out = {
      poi_rate: rates.network_poi_rate,
      share_rate: rates.network_share_rate,
      network_poi_rate: rates.network_poi_rate,
      network_poi_target: rates.network_poi_target,
      network_share_rate: rates.network_share_rate,
      window_seconds: rates.window_seconds,
    };
    // Cumulative totals are accounting data for internal APIs only. Public
    // status/SSE payloads expose rolling window rates, never lifetime totals.
    if (includeCumulative) {
      out.cumulative_units = rates.cumulative_units || 0;
      out.cumulative_shares = rates.cumulative_shares || 0;
    }
    return out;
  }

  function publicRateStats(rates) {
    const out = {...rates};
    delete out.cumulative_units;
    delete out.cumulative_shares;
    if (Array.isArray(out.by_worker)) {
      out.by_worker = out.by_worker.map((w) => {
        const row = {...w};
        delete row.cumulative_units;
        delete row.cumulative_shares;
        return row;
      });
    }
    return out;
  }

  function isPoiMode(coin) {
    const proto = String((cfg.network && (cfg.network.protocol || cfg.network.rpc_type)) || '').toLowerCase();
    if (proto === 'phantomx' || proto === 'phx') return true;
    const dc = coin && coin.daemon_config ? coin.daemon_config : {};
    const p2 = String(dc.rpc_protocol || dc.protocol || '').toLowerCase();
    return p2 === 'phantomx' || p2 === 'phx';
  }

  // PoI wallet accounting reads the same payout ledger and recorded blocks
  // that drive the 10-minute settlement cycle. No balance is invented when
  // the required real records are missing.
  function walletPayoutFields(coin, address, wallet) {
    let st = {};
    try { st = payout.loadState(); } catch (_) {}
    const snap = snapshot();
    const tip = snap && snap.network && snap.network.height;
    const accounting = payout.walletAccounting
      ? payout.walletAccounting(cfg, db, coin, address, tip)
      : {};
    const entry = st.pending_balances && st.pending_balances[coin && coin.id];
    const raw = entry && entry.addresses && entry.addresses[address];
    const ledgerPending = raw != null && Number.isFinite(Number(raw)) ? Number(raw) : null;
    const pending = wallet && wallet.pending_balance != null ? wallet.pending_balance : ledgerPending;
    const paid = accounting.paid_balance != null
      ? accounting.paid_balance
      : (wallet && wallet.paid != null ? wallet.paid : null);
    return {
      pending_balance: pending,
      pending_balance_availability: pending != null ? 'available' : 'not_available',
      pending_balance_as_of: entry && entry.updated_at ? entry.updated_at : null,
      confirmed_balance: wallet && wallet.confirmed_balance != null ? wallet.confirmed_balance : null,
      confirmed_balance_availability: 'not_available',
      paid_balance: paid,
      paid_availability: paid != null ? 'available' : 'not_available',
      paid_as_of: accounting.paid_as_of || null,
      immature_balance: accounting.immature_balance != null
        ? accounting.immature_balance
        : (wallet && wallet.immature_balance != null ? wallet.immature_balance : null),
      immature_availability: accounting.immature_availability
        || (wallet && wallet.immature_balance != null ? 'available' : 'not_available'),
      immature_as_of: accounting.immature_as_of || null,
      immature_note: accounting.immature_note || 'Immature rewards are unavailable.',
      payout_schedule: payout.scheduleFor(st, cfg),
    };
  }

  function publicStatusPayload() {
    const st = snapshot();
    const primary = activeCoinOf(runtime);
    const ov = primary && db.getCoinDashboardStats ? db.getCoinDashboardStats(primary.id) : db.getOverview();
    const poiMode = isPoiMode(primary);
    const poi = poiMode && db.getPoiPoolStats ? db.getPoiPoolStats(primary ? primary.id : 1, null) : null;
    const poolSize = poiMode && db.getPoiPoolSize ? db.getPoiPoolSize(primary ? primary.id : 1) : null;
    const rates = poiRatesForCoin(primary);
    const rateFields = networkRateFields(rates);
    const payout = poiMode ? null : derivePayoutMetrics(primary, st.network && st.network.difficulty, ov);
    const pc = runtime.getPublicConfig();
    const poolLuck = poiMode
      ? {status: 'PoI mode', reason: 'Pool luck and hashrate are not used in Proof of Internet. Rewards are based on validated internet contributions per epoch.', category: 'PoI'}
      : payout.pool_luck;
    const estRewards = poiMode
      ? {status: 'PoI epoch rewards', reason: 'Base split 90% PoI contributors / 10% verifiers. The pool fee is configured by the operator and deducted from the PoI share; it is not a fixed number.', split: {poi_contributors_percent: 90, verifier_base_percent: 10, pool_fee_configurable: true}}
      : payout.estimated_rewards;
    return {
      ok: true,
      mode: poiMode ? 'proof_of_internet' : 'pow',
      ...st,
      ...rateFields,
      ...(poiMode ? poiCapacityFields(primary ? primary.id : 1) : emptyPoiCapacityFields()),
      ...(poiMode ? poiEffortFields(primary) : {}),
      ...(poiMode ? poiDifficultyFields : unavailablePoiDifficulty('PoI Difficulty is only available in PoI mode.')),
      pool: {
        ...st.pool, ...ov,
        hashrate: poiMode ? null : (st.pool.hashrate || ov.hashrate || 0),
        // Derived from real recorded shares, not a simulated value.
        shares_per_second: poiMode ? null : (ov.valid_shares_24h != null ? Number(ov.valid_shares_24h) / 86400 : null),
        poi_workers: poi ? (poi.totals && poi.totals.workers || 0) : undefined,
        poi_shares: poi ? (poi.totals && poi.totals.shares || 0) : undefined,
        poi_units: poi ? (poi.totals && poi.totals.units || 0) : undefined,
        pool_size_bytes: poolSize ? poolSize.pool_size_bytes : undefined,
        ...rateFields,
      },
      poi,
      poi_rate_stats: publicRateStats(rates),
      pool_size: poolSize,
      network_hashrate: poiMode ? null : networkHashrateFor(primary),
      hashrate_availability: poiMode ? 'not_available' : 'available',
      // These objects always carry a status/reason. The UI renders the specific
      // waiting/insufficient state instead of a generic N/A.
      pool_luck: poolLuck,
      estimated_rewards: estRewards,
      last_block_found: (primary && st.lastBlock && st.lastBlock.coinId === primary.id)
        ? st.lastBlock
        : (ov.last_block || null),
      overview: ov,
      public: pc,
      stratum_endpoint: netutil.getStratumEndpointHint(cfg),
      pool_api_url: (cfg.pool && cfg.pool.api_url) || (netutil.getDashboardAccessUrls(cfg)[0] || ''),
      dashboard_urls: netutil.getDashboardAccessUrls(cfg)
    };
  }

  function safeConfigForAdmin() {
    // Internal runtime objects reference each other (and cfg), so they must be
    // removed BEFORE cloning to avoid circular JSON errors.
    const shallow = {...cfg};
    for (const key of Object.keys(shallow)) if (key.startsWith('_')) delete shallow[key];
    const safe = JSON.parse(JSON.stringify(shallow));
    if (safe.network) {
      safe.network.rpc_password = safe.network.rpc_password ? '***' : '';
      safe.network.rpc_user = safe.network.rpc_user ? '***' : '';
      if (Array.isArray(safe.network.endpoints)) {
        safe.network.endpoints = safe.network.endpoints.map((ep) => Object.assign({}, ep, {
          user: ep.user ? '***' : '',
          password: ep.password ? '***' : '',
          rpc_user: ep.rpc_user ? '***' : '',
          rpc_password: ep.rpc_password ? '***' : '',
        }));
      }
    }
    if (safe.dashboard && safe.dashboard.auth) {
      safe.dashboard.auth.password_hash = safe.dashboard.auth.password_hash ? '***' : '';
    }
    if (safe.verification) {
      for (const key of ['session_shared_secret', 'verifier_secret_hex', 'aggregator_secret_hex']) {
        if (safe.verification[key]) safe.verification[key] = '***';
      }
    }
    return safe;
  }

  // ---------- SSE events ----------
  const sseClients = new Set(); // {res, coinId, symbol, hb}
  function sseWrite(client, event, data) {
    try {
      const seq = ++sseSeq;
      if (event) client.res.write(`event: ${event}\n`);
      client.res.write(`id: ${seq}\n`);
      client.res.write(`retry: 3000\n`);
      const payload = (data && typeof data === 'object' && !Array.isArray(data))
        ? {...data, seq}
        : {value: data, seq};
      client.res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } catch (_) {}
  }
  function broadcastCoinEvent(rawEvt) {
    if (!sseClients.size) return;
    const evt = sanitizePublicEvent(rawEvt);
    for (const c of sseClients) {
      if (c.coinId && String(c.coinId) !== String(evt.coinId)) continue;
      if (c.symbol && String(c.symbol).toUpperCase() !== String(evt.coinSymbol || '').toUpperCase()) continue;
      sseWrite(c, evt.type || 'pool_event', evt);
    }
  }
  try {
    const stratum = cfg._stratum;
    if (stratum && typeof stratum.on === 'function') {
      stratum.on('pool_event', broadcastCoinEvent);
    }
  } catch (_) {}
  setInterval(() => {
    if (!sseClients.size) return;
    for (const c of sseClients) {
      try {
        const coin = runtime.getCoinBySymbolOrId(c.coinId || c.symbol);
        const payload = coin ? buildCoinPublic(coin) : {ok:true, ts: Date.now()};
        sseWrite(c, 'tick', payload);
      } catch (_) {}
    }
  }, 1000);

  function handleSse(req, res, coin) {
    if (sseClients.size >= 100) return sendJson(res, 503, {ok:false, error:'Too many realtime connections'});
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const client = {res, coinId: coin ? coin.id : null, symbol: coin ? coin.symbol : null};
    sseClients.add(client);
    sseWrite(client, 'hello', {ok:true, ts: Date.now(), coin: coin ? {id: coin.id, symbol: coin.symbol, name: coin.name} : null});
    if (coin) sseWrite(client, 'tick', buildCoinPublic(coin));
    const hb = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) {} }, 25000);
    req.on('close', () => { clearInterval(hb); sseClients.delete(client); try { res.end(); } catch (_) {} });
  }

  // ---------- Global SSE stream (whole /api/status payload) ----------
  // The legacy page already uses the per-coin stream. The Next.js dashboard
  // needs one connection that carries hashrate, share counters and blocks for
  // the active coin, so this endpoint pushes the exact /api/status payload.
  const globalSseClients = new Set();
  function broadcastGlobalStatus(event, evt) {
    if (!globalSseClients.size) return;
    let payload;
    try { payload = publicStatusPayload(); } catch (_) { payload = {ok: true, ts: Date.now()}; }
    if (evt) payload.pool_event = sanitizePublicEvent(evt);
    for (const c of globalSseClients) sseWrite(c, event || 'status', payload);
  }
  try {
    const stratum = cfg._stratum;
    if (stratum && typeof stratum.on === 'function') {
      // Push immediately on shares/blocks instead of waiting for the next tick.
      stratum.on('pool_event', (evt) => {
        const t = evt && evt.type;
        if (t === 'share_accepted' || t === 'share_rejected' || t === 'share_stale' ||
            t === 'block_found' || t === 'block_accepted' || t === 'block_rejected' ||
            t === 'block_submit_error' ||
            t === 'miner_connected' || t === 'miner_disconnected' || t === 'new_block_template') {
          broadcastGlobalStatus(t, evt);
        }
      });
    }
  } catch (_) {}
  setInterval(() => { if (globalSseClients.size) broadcastGlobalStatus('status', null); }, 1000);

  function handleGlobalSse(req, res) {
    if (globalSseClients.size >= 100) return sendJson(res, 503, {ok:false, error:'Too many realtime connections'});
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const client = {res};
    globalSseClients.add(client);
    sseWrite(client, 'hello', {ok: true, ts: Date.now()});
    sseWrite(client, 'status', publicStatusPayload());
    const hb = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) {} }, 25000);
    req.on('close', () => { clearInterval(hb); globalSseClients.delete(client); try { res.end(); } catch (_) {} });
  }

  async function handleApi(req, res, parsed) {
    const p = parsed.pathname || '/';
    const method = req.method || 'GET';
    const ip = clientAddressFor(req);
    const q = parsed.searchParams || new URLSearchParams();

    // LibreSpeed-compatible probes are handled before the dashboard rate
    // limit and never parse a JSON body except at session creation/finish.
    if (await speedtest.handle(req, res, parsed)) return;

    // Throttle public REST calls. Realtime streams have their own connection
    // caps and are excluded here.
    if (p.startsWith('/api/') && !p.startsWith('/api/admin/') && !/\/events\/?$/.test(p)) {
      if (!publicApiAllowed(ip)) return sendJson(res, 429, {ok:false, error:'Too many requests. Please slow down.'});
    }

    // --- Public APIs (existing + enhanced) ---
    if (p === '/api/events' && method === 'GET') return handleGlobalSse(req, res);
    // A browser following the dashboard link gets a rendered API Explorer;
    // API clients keep the same machine-readable /api/docs JSON contract.
    const accept = String(req.headers.accept || '').toLowerCase();
    const wantsExplorer = p === '/api/explorer' || (p === '/api/docs' && q.get('format') !== 'json' &&
      accept.includes('text/html') && !accept.includes('application/json'));
    if (method === 'GET' && wantsExplorer) return sendHtml(res, 200, renderApiExplorerHtml(apiDocs));
    if (p === '/api/docs' && method === 'GET') return sendJson(res, 200, apiDocs);
    if (p === '/api/status' && method === 'GET') return sendJson(res, 200, publicStatusPayload());
    if (p === '/api/overview' && method === 'GET') {
      const st = snapshot(); const primary = activeCoinOf(runtime);
      const ov = primary && db.getCoinDashboardStats ? db.getCoinDashboardStats(primary.id) : db.getOverview();
      return sendJson(res, 200, {ok: true, ...ov, ...st.pool, network: st.network, public: runtime.getPublicConfig()});
    }
    if (p === '/api/miners' && method === 'GET') {
      const primary = activeCoinOf(runtime);
      if (primary && db.queryMiners) {
        const r = db.queryMiners(primary.id, {limit: Math.min(Number(q.get('limit'))||200, 500), offset: Number(q.get('offset'))||0, q: q.get('q')||''});
        return sendJson(res, 200, {ok:true, miners: r.miners.map(m=>sanitizeMinerRow(m, primary)), total: r.total});
      }
      return sendJson(res, 200, {ok: true, miners: db.getMiners(200)});
    }
    if (p === '/api/workers' && method === 'GET') {
      const primary = activeCoinOf(runtime);
      if (primary && db.queryWorkers) {
        const r = db.queryWorkers(primary.id, {limit: Math.min(Number(q.get('limit'))||300, 1000), offset: Number(q.get('offset'))||0, q: q.get('q')||''});
        return sendJson(res, 200, {ok:true, workers: r.workers.map(w=>sanitizeWorkerRow(w, primary)), total: r.total});
      }
      return sendJson(res, 200, {ok: true, workers: db.getWorkers(300)});
    }
    if (p === '/api/blocks' && method === 'GET') {
      const primary = activeCoinOf(runtime);
      const r = db.queryBlocks ? db.queryBlocks(primary ? primary.id : (db.primaryCoin && db.primaryCoin.id) || 1, {limit: Math.min(Number(q.get('limit'))||200, 500), offset: Number(q.get('offset'))||0}) : {blocks: db.getBlocks(200)};
      const blocks = await enrichBlockRows(primary, r.blocks || r);
      return sendJson(res, 200, {ok: true, blocks, total: r.total});
    }
    if (p === '/api/payments' && method === 'GET') {
      const primary = activeCoinOf(runtime);
      const r = db.queryPayments ? db.queryPayments(primary ? primary.id : (db.primaryCoin && db.primaryCoin.id) || 1, {limit: Math.min(Number(q.get('limit'))||200, 500), offset: Number(q.get('offset'))||0}) : {payments: db.getPayments(200)};
      return sendJson(res, 200, {ok: true, payments: r.payments || r, total: r.total});
    }
    if (p === '/api/coins' && method === 'GET') return sendJson(res, 200, {ok: true, coins: runtime.getPublicConfig().coins});
    // Internal configuration and log tails are admin-only: they contain host
    // paths, endpoint hints and usernames that must never be public.
    if (p === '/api/config' && method === 'GET') {
      if (!auth.getSession(req)) return sendJson(res, 401, {ok:false, error:'Unauthorized'});
      const safe = safeConfigForAdmin();
      return sendJson(res, 200, {ok: true, config: safe, public: runtime.getPublicConfig()});
    }
    if (p === '/api/logs' && method === 'GET') {
      if (!auth.getSession(req)) return sendJson(res, 401, {ok:false, error:'Unauthorized'});
      const file = cfg.logging.file; let tail = '';
      try { if (fs.existsSync(file)) { const data = fs.readFileSync(file, 'utf8'); tail = data.slice(-20000); } } catch (_) {}
      return sendJson(res, 200, {ok: true, tail});
    }

    // --- Per-coin public pool APIs (/api/pool/:symbol/...) ---
    let mp = p.match(/^\/api\/pool\/([^\/]+)\/?$/);
    if (mp && method === 'GET') {
      const coin = runtime.getCoinBySymbolOrId(decodeURIComponent(mp[1]));
      if (!coin) return sendJson(res, 404, {ok:false, error:'Coin not found'});
      return sendJson(res, 200, buildCoinPublic(coin));
    }
    mp = p.match(/^\/api\/pool\/([^\/]+)\/miners\/?$/);
    if (mp && method === 'GET') {
      const coin = runtime.getCoinBySymbolOrId(decodeURIComponent(mp[1]));
      if (!coin) return sendJson(res, 404, {ok:false, error:'Coin not found'});
      if (!vis(coin).publicMinerList) return sendJson(res, 403, {ok:false, error:'Miner list is not public for this coin', miners: [], total: 0});
      const r = db.queryMiners(coin.id, {limit: q.get('limit')||50, offset: q.get('offset')||0, q: q.get('q')||'', sort: q.get('sort')||'hashrate'});
      return sendJson(res, 200, {ok:true, miners: r.miners.map(m=>sanitizeMinerRow(m, coin)), total: r.total, limit: r.limit, offset: r.offset});
    }
    mp = p.match(/^\/api\/pool\/([^\/]+)\/workers\/?$/);
    if (mp && method === 'GET') {
      const coin = runtime.getCoinBySymbolOrId(decodeURIComponent(mp[1]));
      if (!coin) return sendJson(res, 404, {ok:false, error:'Coin not found'});
      const r = db.queryWorkers(coin.id, {limit: q.get('limit')||50, offset: q.get('offset')||0, q: q.get('q')||'', sort: q.get('sort')||'last_seen', status: q.get('status')||'', address: q.get('address')||null});
      return sendJson(res, 200, {ok:true, workers: r.workers.map(w=>sanitizeWorkerRow(w, coin)), total: r.total, limit: r.limit, offset: r.offset});
    }
    mp = p.match(/^\/api\/pool\/([^\/]+)\/blocks\/?$/);
    if (mp && method === 'GET') {
      const coin = runtime.getCoinBySymbolOrId(decodeURIComponent(mp[1]));
      if (!coin) return sendJson(res, 404, {ok:false, error:'Coin not found'});
      if (!vis(coin).publicBlockInformation) return sendJson(res, 403, {ok:false, error:'Block information is not public for this coin', blocks: [], total: 0});
      const r = db.queryBlocks(coin.id, {limit: q.get('limit')||50, offset: q.get('offset')||0});
      const enriched = await enrichBlockRows(coin, r.blocks);
      const blocks = enriched.map(b => ({
        ...b,
        finder: vis(coin).publicWalletAddress ? (b.address || null) : (b.address ? maskAddress(b.address) : null),
        worker: vis(coin).publicWorkerName ? (b.worker || null) : (b.worker ? '(hidden)' : null),
      }));
      return sendJson(res, 200, {ok:true, blocks, total: r.total, limit: r.limit, offset: r.offset});
    }
    mp = p.match(/^\/api\/pool\/([^\/]+)\/payments\/?$/);
    if (mp && method === 'GET') {
      const coin = runtime.getCoinBySymbolOrId(decodeURIComponent(mp[1]));
      if (!coin) return sendJson(res, 404, {ok:false, error:'Coin not found'});
      if (!vis(coin).publicPaymentHistory) return sendJson(res, 403, {ok:false, error:'Payment history is not public for this coin', payments: [], total: 0});
      const r = db.queryPayments(coin.id, {limit: q.get('limit')||50, offset: q.get('offset')||0, address: q.get('address')||null});
      const payments = r.payments.map(p => ({...p, address: vis(coin).publicWalletAddress ? p.address : maskAddress(p.address)}));
      return sendJson(res, 200, {ok:true, payments, total: r.total, limit: r.limit, offset: r.offset, summary: r.summary || null});
    }
    mp = p.match(/^\/api\/pool\/([^\/]+)\/leaderboard\/?$/);
    if (mp && method === 'GET') {
      const coin = runtime.getCoinBySymbolOrId(decodeURIComponent(mp[1]));
      if (!coin) return sendJson(res, 404, {ok:false, error:'Coin not found'});
      if (!vis(coin).publicMinerList) return sendJson(res, 403, {ok:false, error:'Leaderboard not public for this coin', items: []});
      const r = db.getLeaderboard(coin.id, {type: q.get('type')||'hashrate', limit: q.get('limit')||25});
      return sendJson(res, 200, {ok:true, type: r.type, items: r.items.map(m=>sanitizeMinerRow(m, coin))});
    }
    mp = p.match(/^\/api\/pool\/([^\/]+)\/hashrate\/?$/);
    if (mp && method === 'GET') {
      const coin = runtime.getCoinBySymbolOrId(decodeURIComponent(mp[1]));
      if (!coin) return sendJson(res, 404, {ok:false, error:'Coin not found'});
      const range = q.get('range') || '1h';
      const key = `hr:${coin.id}:${range}:pool`;
      const data = cacheGet(key, 15000, () => db.getHashrateSeries ? db.getHashrateSeries(coin.id, {range}) : {range, points: []});
      return sendJson(res, 200, {ok:true, ...data});
    }
    mp = p.match(/^\/api\/pool\/([^\/]+)\/wallet\/([^\/]+)\/?$/);
    if (mp && method === 'GET') {
      const coin = runtime.getCoinBySymbolOrId(decodeURIComponent(mp[1]));
      if (!coin) return sendJson(res, 404, {ok:false, error:'Coin not found'});
      if (!vis(coin).publicWalletAddress) return sendJson(res, 403, {ok:false, error:'Wallet details are not public for this coin'});
      const address = decodeURIComponent(mp[2]);
      const wallet = db.getWalletStats ? db.getWalletStats(coin.id, address) : null;
      if (!wallet) return sendJson(res, 404, {ok:false, error:'Wallet not found'});
      // PoI workers are identified by worker_id and expose declared capacity,
      // not PoW hashrate. Keep their real fields instead of PoW sanitization.
      const sanitizedWorkers = wallet.poi_mode
        ? (wallet.workers || [])
        : (wallet.workers || []).map(w => sanitizeWorkerRow(w, coin));
      const payments = vis(coin).publicPaymentHistory && db.queryPayments ? db.queryPayments(coin.id, {limit: 50, offset: 0, address}) : {payments: [], total: 0, summary: null};
      const payoutFields = walletPayoutFields(coin, address, wallet);
      return sendJson(res, 200, {ok:true, coin: {id: coin.id, symbol: coin.symbol, name: coin.name}, wallet: {
        address: wallet.address,
        status: wallet.status,
        hashrate: wallet.hashrate != null ? wallet.hashrate : null,
        hashrate_avg_24h: wallet.hashrate_avg_24h != null ? wallet.hashrate_avg_24h : null,
        valid_shares: wallet.valid_shares || 0,
        invalid_shares: wallet.invalid_shares || 0,
        stale_shares: wallet.stale_shares != null ? wallet.stale_shares : null,
        units: wallet.units != null ? wallet.units : null,
        poi_mode: wallet.poi_mode === true,
        workers_count: wallet.workers_count || 0,
        workers_online: wallet.workers_online || 0,
        first_seen: wallet.first_seen || null,
        last_seen: wallet.last_seen || null,
        last_block_found: wallet.last_block_found || null,
        blocks_found: wallet.blocks_found != null ? wallet.blocks_found : null,
        pending_balance: payoutFields.pending_balance,
        pending_balance_availability: payoutFields.pending_balance_availability,
        pending_balance_as_of: payoutFields.pending_balance_as_of,
        confirmed_balance: payoutFields.confirmed_balance,
        confirmed_balance_availability: payoutFields.confirmed_balance_availability,
        payout_schedule: payoutFields.payout_schedule,
        paid: payoutFields.paid_balance,
        paid_availability: payoutFields.paid_availability,
        paid_as_of: payoutFields.paid_as_of,
        immature_balance: payoutFields.immature_balance,
        immature_availability: payoutFields.immature_availability,
        immature_as_of: payoutFields.immature_as_of,
        immature_note: payoutFields.immature_note,
        workers: sanitizedWorkers,
        payments: (payments.payments || []).map(p => ({...p, address: vis(coin).publicWalletAddress ? p.address : maskAddress(p.address)})),
        payments_total: payments.total || 0,
      }});
    }
    mp = p.match(/^\/api\/pool\/([^\/]+)\/wallet\/([^\/]+)\/hashrate\/?$/);
    if (mp && method === 'GET') {
      const coin = runtime.getCoinBySymbolOrId(decodeURIComponent(mp[1]));
      if (!coin) return sendJson(res, 404, {ok:false, error:'Coin not found'});
      if (!vis(coin).publicWalletAddress) return sendJson(res, 403, {ok:false, error:'Wallet details are not public for this coin'});
      const address = decodeURIComponent(mp[2]);
      const range = q.get('range') || '1h';
      const worker = q.get('worker');
      const key = `hr:${coin.id}:${range}:w:${address}:${worker||''}`;
      const data = cacheGet(key, 15000, () => db.getHashrateSeries ? db.getHashrateSeries(coin.id, {range, address, worker: worker != null ? worker : null}) : {range, points: []});
      return sendJson(res, 200, {ok:true, address, ...data});
    }
    mp = p.match(/^\/api\/pool\/([^\/]+)\/events\/?$/);
    if (mp && method === 'GET') {
      const coin = runtime.getCoinBySymbolOrId(decodeURIComponent(mp[1]));
      if (!coin) return sendJson(res, 404, {ok:false, error:'Coin not found'});
      return handleSse(req, res, coin);
    }

    // --- PoI (Proof of Internet) pool APIs ---
    // These endpoints align pool data with the PhantomX PoI/pool protocol.
    // A share is accepted only after an aggregator certificate is verified and
    // the latest reward block is finalized by the node's BFT quorum.
    if (p === '/api/poi/info' && method === 'GET') {
      const coin = activeCoinOf(runtime);
      return sendJson(res, 200, {
        ok: true,
        mode: 'proof_of_internet',
        protocol_version: WORKER_PROTOCOL_CURRENT,
        worker_id: WORKER_ID_FORMAT,
        worker_protocol: {
          current_version: WORKER_PROTOCOL_CURRENT,
          min_version: WORKER_PROTOCOL_MIN,
          legacy_token_cutover_height: workerProtocol.cutoverHeight,
          max_request_bytes: workerProtocol.maxRequestBytes,
          worker_name_pattern: WORKER_NAME_PATTERN,
        },
        coin: coin ? {id: coin.id, name: coin.name, symbol: coin.symbol, algorithm: coin.algorithm} : null,
        reward_split: {
          poi_contributors_percent: 90,
          verifier_base_percent: 10,
          pool_fee_configurable: true,
          note: 'Base split 90% PoI / 10% verifier. The pool fee is configured by the operator (pool_fee/fee_percent) and deducted from the PoI contributor share.',
        },
        roles: ['poi_worker', 'verifier_worker', 'pool_operator', 'storage_provider', 'storage_client'],
        capacity_units: ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB', 'ZiB'],
        maturity: { blocks: 100, note: 'Reward/coinbase is immature until 100 block confirmations before it can be sent or claimed.' },
        endpoints: {
          register: 'POST /api/poi/register',
          submit: 'POST /api/poi/submit (evidence_hash_hex=64-hex, optional bandwidth/uptime/latency/relay/score_milli)',
          stats: 'GET /api/poi/stats?epoch=<n>',
          workers: 'GET /api/poi/workers',
          offline: 'POST /api/poi/offline',
          worker_detail: 'GET /api/poi/worker?worker_id=<id>',
          series: 'GET /api/poi/series?range=24h',
          size: 'GET /api/poi/size',
          capacity: 'POST /api/poi/capacity',
          speedtest_config: 'GET /api/speedtest/config',
          speedtest_session: 'POST /api/speedtest/session',
          speedtest_finish: 'POST /api/speedtest/finish',
          payout_status: 'GET /api/payout/status',
          realtime_status: 'GET /api/realtime/status',
        },
        note: 'PoI share submission is accounted by pool. Worker protocol 2 is tokenless; legacy auth_token fields are ignored in version 1 until chain height 8000 and rejected afterwards. Independent verifier attestation and chain settlement require blockchain PoI RPC finalization. Verified pool-observed throughput is authoritative for PoI Power and does not change authorization or rewards.',
      });
    }
    if (p === '/api/poi/stats' && method === 'GET') {
      const coin = activeCoinOf(runtime);
      const epoch = q.get('epoch');
      const stats = db.getPoiPoolStats ? db.getPoiPoolStats(coin ? coin.id : 1, epoch) : {ok:false, error:'not supported'};
      return sendJson(res, 200, stats);
    }
    if (p === '/api/poi/workers' && method === 'GET') {
      const coin = activeCoinOf(runtime);
      const res2 = db.listPoiWorkers ? db.listPoiWorkers(coin ? coin.id : 1, {
        limit: q.get('limit'), offset: q.get('offset'), q: q.get('q'), role: q.get('role'),
      }) : {ok:false, error:'not supported'};
      const rates = poiRatesForCoin(coin);
      const byWorker = rates.by_worker || [];
      const workers = (res2.workers || []).map(w => {
        const r = byWorker.find(x => String(x.worker_id) === String(w.worker_id));
        return {
          ...w,
          poi_rate: r ? r.rate_units : 0,
          share_rate: r ? r.share_rate : 0,
          cumulative_units: r ? r.cumulative_units : 0,
          cumulative_shares: r ? r.cumulative_shares : 0,
        };
      });
      return sendJson(res, 200, {...res2, workers, ...networkRateFields(rates, {includeCumulative: true}), poi_rate_stats: rates});
    }
    // Worker detail + share history: GET /api/poi/worker?worker_id=...
    if (p === '/api/poi/worker' && method === 'GET') {
      const coin = activeCoinOf(runtime);
      const workerId = q.get('worker_id') || q.get('id') || '';
      if (!workerId) return sendJson(res, 400, {ok:false, error:'worker_id required'});
      const detail = db.getPoiWorkerDetail ? db.getPoiWorkerDetail(coin ? coin.id : 1, workerId, {limit: q.get('limit') || 50}) : {ok:false, error:'not supported'};
      const rates = poiRatesForCoin(coin);
      const fields = poiRateFields(workerId, rates);
      return sendJson(res, detail.ok ? 200 : 404, {
        ...detail,
        ...fields,
        poi_rate_stats: rates,
        worker: detail.worker ? {
          ...detail.worker,
          poi_rate: fields.poi_rate,
          share_rate: fields.share_rate,
          cumulative_units: fields.cumulative_units,
          cumulative_shares: fields.cumulative_shares,
        } : detail.worker,
      });
    }
    if (p === '/api/poi/series' && method === 'GET') {
      const coin = activeCoinOf(runtime);
      const series = db.getPoiShareSeries ? db.getPoiShareSeries(coin ? coin.id : 1, {range: q.get('range') || '24h'}) : {ok:false, error:'not supported'};
      return sendJson(res, 200, series);
    }
    // Pool Size = total committed storage capacity (bytes) from storage providers.
    if (p === '/api/poi/size' && method === 'GET') {
      const coin = activeCoinOf(runtime);
      const size = db.getPoiPoolSize ? db.getPoiPoolSize(coin ? coin.id : 1) : {ok:false, error:'not supported'};
      return sendJson(res, 200, size);
    }
    if (p === '/api/poi/capacity' && method === 'POST') {
      let body = null;
      let coin = null;
      try {
        coin = activeCoinOf(runtime);
        const parsed = await workerRequest(req, coin);
        body = parsed.body;
        await verifyRemoteWorkerIdentity(body, coin, ip, body.worker_id || body.workerId, false);
        const r = db.updatePoiWorkerCapacity(
          body.worker_id || body.workerId,
          undefined,
          body.capacity_bytes != null ? body.capacity_bytes : (body.capacity != null ? body.capacity : body.capacityBytes),
          body.declared_mbps != null ? body.declared_mbps : body.declaredMbps
        );
        return sendJson(res, 200, r);
      } catch (e) {
        await recordSecurityAudit({
          event_type: 'ANTI_SYBIL_ADMISSION',
          actor: String((body && (body.operator_id || body.operatorId)) || 'unknown'),
          action: 'capacity',
          result: 'REJECTED',
          object: {
            worker_id: String((body && (body.worker_id || body.workerId)) || ''),
            coin_id: coin ? coin.id : 1,
            code: e && e.code ? String(e.code) : 'capacity_failed',
            reason: String(e && e.message || e).slice(0, 500),
          },
        }, true).catch((auditErr) => {
          e = policyError('audit_delivery_unavailable', `audit delivery failed: ${auditErr.message}`, 503);
        });
        return workerPolicyError(res, e);
      }
    }
    if (p === '/api/poi/register' && method === 'POST') {
      let body = null;
      let coin = null;
      try {
        coin = activeCoinOf(runtime);
        const parsed = await workerRequest(req, coin);
        body = parsed.body;
        const workerPolicy = await enforceWorkerRegistrationPolicy(body, coin, ip);
        const r = db.registerPoiWorker({
          workerId: body.worker_id || body.workerId,
          operatorId: workerPolicy.operatorId || body.operator_id || body.operatorId,
          role: body.role || 'poi_worker',
          coinId: coin ? coin.id : 1,
          meta: body.meta,
          capacityBytes: body.capacity_bytes != null ? body.capacity_bytes : (body.capacity != null ? body.capacity : body.capacityBytes),
          declaredMbps: body.declared_mbps != null ? body.declared_mbps : body.declaredMbps,
          workerName: body.worker_name || body.workerName,
          address: workerPolicy.address || body.address || body.wallet_address || body.walletAddress,
          sourcePrefix: workerPolicy.sourcePrefix,
          identityPubkeyHex: workerPolicy.verifiedIdentity ? workerPolicy.verifiedIdentity.identityPubkeyHex : '',
        });
        // Registration has no epoch/evidence yet, so this session token is
        // provisional. The authoritative token is returned by submit. Worker
        // authentication itself is tokenless (no auth_token is required).
        return sendJson(res, 200, {ok: true, ...r, session_token: deriveSessionToken(sessionSharedSecret(), r.worker_id, 0, '')});
      } catch (e) {
        await recordSecurityAudit({
          event_type: 'ANTI_SYBIL_ADMISSION',
          actor: String((body && (body.operator_id || body.operatorId)) || 'unknown'),
          action: 'register',
          result: 'REJECTED',
          object: {
            worker_id: String((body && (body.worker_id || body.workerId)) || ''),
            coin_id: coin ? coin.id : 1,
            code: e && e.code ? String(e.code) : 'register_failed',
            reason: String(e && e.message || e).slice(0, 500),
          },
        }, true).catch((auditErr) => {
          // If the audit sink is required, the rejection still fails closed;
          // surface the audit failure as the operational cause.
          e = policyError('audit_delivery_unavailable', `audit delivery failed: ${auditErr.message}`, 503);
        });
        return workerPolicyError(res, e);
      }
    }
    if (p === '/api/poi/submit' && method === 'POST') {
      let body = null;
      let coin = null;
      try {
        coin = activeCoinOf(runtime);
        const parsed = await workerRequest(req, coin);
        body = parsed.body;
        const workerId = body.worker_id || body.workerId;
        await verifyRemoteWorkerIdentity(body, coin, ip, workerId, false);
        const blocked = antiSybilBlockReason(workerId);
        if (blocked) {
          return sendJson(res, 403, {ok:false, error:'anti_sybil_rejected: worker temporarily blocked', reason: blocked});
        }
        const r = db.submitPoiShare({
          workerId: body.worker_id || body.workerId,
          role: body.role || 'poi_worker',
          epoch: body.epoch,
          units: body.units,
          evidenceHashHex: body.evidence_hash_hex || body.evidenceHashHex || body.evidence_hash,
          coinId: coin ? coin.id : 1,
          bandwidthMilli: body.bandwidth_milli ?? body.bandwidthMilli ?? (body.components && body.components.bandwidth),
          uptimeMilli: body.uptime_milli ?? body.uptimeMilli ?? (body.components && body.components.uptime),
          latencyMilli: body.latency_milli ?? body.latencyMilli ?? (body.components && body.components.latency),
          relayMilli: body.relay_milli ?? body.relayMilli ?? (body.components && body.components.relay),
          scoreMilli: body.score_milli ?? body.scoreMilli ?? (body.components && body.components.score),
          components: body.components,
          minShareIntervalSeconds: cfg.metrics && cfg.metrics.min_share_interval_seconds,
        });
        let verification;
        try {
          verification = await poiCertificateClient.ensureCertificate({
            coinId: coin ? coin.id : 1,
            workerId: r.worker_id,
            epoch: r.epoch,
            evidenceHashHex: r.evidence_hash_hex,
            units: r.units,
          });
        } catch (e) {
          const reason = e && e.message ? e.message : String(e);
          if (isAntiSybilReason(reason)) noteAntiSybilBlock(r && r.worker_id, reason);
          try {
            db.rejectPoiShare && db.rejectPoiShare({
              workerId: r.worker_id,
              epoch: r.epoch,
              evidenceHashHex: r.evidence_hash_hex,
              reason,
            });
          } catch (_) {}
          return sendJson(res, 400, {
            ok: false,
            error: `PoI certificate verification failed: ${reason}`,
            verification: {status: 'failed', reason},
          });
        }
        let blockFinality;
        try {
          blockFinality = await poiBlockFinalizer.finalizeLatest({
            rewardAddress: body.reward_address || body.rewardAddress || body.address || body.operator_id,
          });
        } catch (e) {
          blockFinality = {status: 'failed', reason: e && e.message ? e.message : String(e)};
        }
        const recordedBlock = await recordFinalizedPoiBlock(coin, blockFinality);
        const rates = poiRatesForCoin(coin);
        return sendJson(res, 200, {
          ...r,
          session_token: deriveSessionToken(sessionSharedSecret(), r.worker_id, r.epoch, r.evidence_hash_hex),
          certificate_hash: verification.certificate_hash,
          pool_reward_address: verification.pool_reward_address || null,
          verification: {
            status: verification.status,
            certificate_hash: verification.certificate_hash,
            result: verification.result || null,
            quorum_achieved: verification.quorum_achieved == null ? null : verification.quorum_achieved,
            quorum_required: verification.quorum_required == null ? null : verification.quorum_required,
            min_quorum: verification.min_quorum == null ? null : verification.min_quorum,
            reused: !!verification.reused,
          },
          block_finality: blockFinality,
          recorded_block: recordedBlock,
          ...poiRateFields(r.worker_id, rates),
          poi_rate_stats: rates,
        });
      } catch (e) {
        await recordSecurityAudit({
          event_type: 'ANTI_SYBIL_ADMISSION',
          actor: String((body && (body.operator_id || body.operatorId)) || 'unknown'),
          action: 'submit',
          result: 'REJECTED',
          object: {
            worker_id: String((body && (body.worker_id || body.workerId)) || ''),
            coin_id: coin ? coin.id : 1,
            code: e && e.code ? String(e.code) : 'submit_failed',
            reason: String(e && e.message || e).slice(0, 500),
          },
        }, true).catch((auditErr) => {
          e = policyError('audit_delivery_unavailable', `audit delivery failed: ${auditErr.message}`, 503);
        });
        return workerPolicyError(res, e);
      }
    }
    if (p === '/api/poi/offline' && method === 'POST') {
      try {
        const {body} = await workerRequest(req, activeCoinOf(runtime));
        const workerId = body.worker_id || body.workerId || '';
        const r = db.setPoiWorkerOffline
          ? db.setPoiWorkerOffline(workerId)
          : {ok:false, error:'not supported'};
        if (r.ok && workerId) {
          // Core may be unavailable; the local offline accounting still succeeds.
          try { await withdrawMeasurement({workerId}); } catch (_) {}
        }
        return sendJson(res, r.ok ? 200 : 400, r);
      } catch (e) {
        return sendJson(res, 400, {ok:false, error: e && e.message ? e.message : String(e)});
      }
    }

    // --- Pool payout / realtime status ---
    if (p === '/api/payout/status' && method === 'GET') {
      let st = {};
      try { st = payout.loadState(); } catch (_) {}
      return sendJson(res, 200, {
        ok: true,
        ...st,
        schedule: payout.scheduleFor(st, cfg),
        fee_tier: payout.feeTierFor(cfg),
        fee_tiers: payout.confirmationFeeTiers(),
      });
    }
    if (p === '/api/realtime/status' && method === 'GET') {
      const coin = activeCoinOf(runtime);
      const poiStats = db.getPoiPoolStats ? db.getPoiPoolStats(coin ? coin.id : 1, q.get('epoch')) : null;
      const rates = poiRatesForCoin(coin);
      const tipHeight = Number((state && state.network && state.network.height) || 0);
      let payoutState = {};
      try { payoutState = payout.loadState(); } catch (_) {}
      const payload = {
        ok: true,
        updated_at: new Date().toISOString(),
        algorithm: 'poi',
        reward_split: { poi_contributors_percent: 90, verifier_base_percent: 10, pool_fee_configurable: true },
        payout: { auto: true, min_payout: (cfg.rewards && cfg.rewards.minimum_payout) || 0.01, pool_fee_percent: (cfg.rewards && cfg.rewards.pool_fee) || 1, last_run: payoutState.last_run || null, last_results: payoutState.last_results || [] },
        pool: poiStats,
        chain: { height: tipHeight },
        security_audit: securityAuditStatus(),
        ...networkRateFields(rates),
        poi_rate_stats: publicRateStats(rates),
      };
      try {
        const outDir = path.join(__dirname, '..', 'web', 'public', 'data');
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, 'status.json'), JSON.stringify(payload, null, 2));
      } catch (_) {}
      return sendJson(res, 200, payload);
    }

    // --- Admin auth APIs ---
    if (p === '/api/admin/login' && method === 'POST') {
      const rl = checkRateLimit(ip);
      if (!rl.ok) {
        try { store.addAuthLog({username: '(rate-limited)', success: false, ip, reason: 'rate_limited'}); } catch (_) {}
        return sendJson(res, 429, {ok:false, error:'Too many login attempts. Try again later.', retryAfter: rl.retryAfter});
      }
      let body; try { body = await readBody(req); } catch (e) { return sendJson(res, 400, {ok:false, error:e.message}); }
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      if (!username || !password) { recordLoginFail(ip); return sendJson(res, 400, {ok:false, error:'Username and password required'}); }
      const user = store.getAdminUserByUsername(username);
      if (!user || !cryptoUtil.verifyPassword(password, user.password_hash)) {
        recordLoginFail(ip);
        try { store.addAuthLog({username, success:false, ip, reason:'invalid_credentials'}); } catch (_) {}
        try { store.addAudit({user_id: user?user.id:null, username, category:'auth', action:'login_failed', details:{reason:'invalid_credentials'}, ip}); } catch (_) {}
        logger.warn('auth', 'Failed admin login for %s from %s', [username, ip]);
        return sendJson(res, 401, {ok:false, error:'Invalid username or password'});
      }
      recordLoginSuccess(ip);
      try { if (store.setLastLogin) store.setLastLogin(user.id); else store.updateAdminUser(user.id, {last_login: Date.now()}); } catch (_) {}
      const sessionInfo = auth.issueSession(res, user, req);
      try { store.addAuthLog({username, success:true, ip, reason:'ok'}); } catch (_) {}
      try { store.addAudit({user_id: user.id, username: user.username, category:'auth', action:'login_success', details:{}, ip}); } catch (_) {}
      logger.info('auth', 'Admin login success: %s (%s) from %s', [user.username, user.role, ip]);
      return sendJson(res, 200, {ok:true, user:{id:user.id, username:user.username, role:user.role}, csrfToken: sessionInfo.csrf, expiresAt: sessionInfo.expires});
    }

    if (p === '/api/admin/logout' && method === 'POST') {
      const sess = auth.getSession(req);
      if (sess) {
        try { store.addAudit({user_id: sess.user_id, username: sess.username, category:'auth', action:'logout', details:{}, ip}); } catch (_) {}
      }
      auth.clearSession(req, res);
      return sendJson(res, 200, {ok:true});
    }

    if (p === '/api/admin/session' && method === 'GET') {
      const sess = auth.getSession(req);
      if (!sess) return sendJson(res, 401, {ok:false, authenticated:false});
      return sendJson(res, 200, {ok:true, authenticated:true, user:{id:sess.user_id, username:sess.username, role:sess.role}, csrfToken: sess.csrf_token, expiresAt: sess.expires_at});
    }

    // --- Admin protected APIs ---
    if (p.startsWith('/api/admin/')) {
      const sess = auth.getSession(req);
      if (!sess) return sendJson(res, 401, {ok:false, error:'Unauthorized'});
      if (['POST','PUT','PATCH','DELETE'].includes(method)) {
        if (!auth.verifyCsrf(req, sess)) return sendJson(res, 403, {ok:false, error:'Invalid CSRF token'});
      }

      const role = String(sess.role || 'viewer').toLowerCase();
      const isSuper = role === 'superadmin' || role === 'super_admin' || role === 'super admin';
      const isAdmin = isSuper || role === 'admin' || role === 'administrator';
      const canWrite = isAdmin;
      const canManageUsers = isSuper || isAdmin;

      if (p === '/api/admin/dashboard' && method === 'GET') {
        const st = snapshot();
        const primary = activeCoinOf(runtime);
        const ov = primary && db.getCoinDashboardStats ? db.getCoinDashboardStats(primary.id) : db.getOverview();
        const coins = runtime.getCoins(true);
        const adminStats = store.getAdminStats ? store.getAdminStats() : {lastActivity: [], recentAudits: []};
        return sendJson(res, 200, {
          ok:true,
          stats: {
            totalCoins: coins.length,
            enabledCoins: coins.filter(c=>c.enabled).length,
            totalMiners: ov.miners != null ? ov.miners : (st.pool.miners || 0),
            totalWorkers: ov.workers != null ? ov.workers : (st.pool.workers || 0),
            totalPoolHashrate: st.pool.hashrate || ov.hashrate || 0,
            totalPoolFee: runtime.getGlobalFee(),
            accepted: ov.accepted || ov.valid_shares_24h || 0,
            rejected: ov.rejected || ov.invalid_shares_24h || 0,
            stale: ov.stale || ov.stale_shares_24h || 0,
            blocksFound: ov.blocksFound || 0,
          },
          status: {
            server: 'online',
            pool: st.stratum && st.stratum.ok ? 'online' : 'warning',
            database: db.driver ? 'online' : 'offline',
            rpc: st.rpc && st.rpc.ok ? 'online' : 'warning',
            dashboard: st.dashboard && st.dashboard.ok ? 'online' : 'offline',
            algorithm: st.algorithmReady ? 'online' : 'warning',
            backend: 'online',
          },
          lastActivity: adminStats.lastActivity || adminStats.recentAudits || [],
          recentLogs: adminStats.recentAudits || adminStats.lastActivity || [],
          monitoring: runtime.getSystemMonitoring({dbDriver: db.driver}),
          snapshot: st,
        });
      }

      if (p === '/api/admin/coins' && method === 'GET') {
        const active = activeCoinOf(runtime);
        const coins = runtime.getCoins(true).map((coin) => {
          const safe = maskCoinSecrets(coin);
          safe.active = !!active && String(active.id) === String(coin.id);
          safe.failover_mode = coinRpc.failoverMode(coin.daemon_config || {});
          return safe;
        });
        return sendJson(res, 200, {ok:true, coins, activeCoinId: active ? active.id : null});
      }
      if (p === '/api/admin/coins' && method === 'POST') {
        if (!canWrite) return sendJson(res, 403, {ok:false, error:'Forbidden'});
        let body; try { body = await readBody(req); } catch (e) { return sendJson(res, 400, {ok:false, error:e.message}); }
        const result = runtime.createCoin(body || {}, sess, ip);
        if (!result.ok) return sendJson(res, 400, {ok:false, errors: result.errors});
        logger.info('admin', 'Coin created by %s: %s (%s)', [sess.username, result.coin.symbol, result.coin.name]);
        return sendJson(res, 200, {ok:true, coin: maskCoinSecrets(result.coin), note: 'Coin saved. New coins are automatically available for per-coin dashboard routes. RPC and fee changes apply to the running pool; use Activate to switch the mining engine to this coin.'});
      }
      let m = p.match(/^\/api\/admin\/coins\/(\d+)$/);
      if (m && method === 'GET') {
        const coin = store.getCoin(m[1]);
        if (!coin) return sendJson(res, 404, {ok:false, error:'Not found'});
        return sendJson(res, 200, {ok:true, coin: maskCoinSecrets(coin)});
      }
      if (m && (method === 'PUT' || method === 'PATCH')) {
        if (!canWrite) return sendJson(res, 403, {ok:false, error:'Forbidden'});
        let body; try { body = await readBody(req); } catch (e) { return sendJson(res, 400, {ok:false, error:e.message}); }
        const result = runtime.updateCoin(m[1], body || {}, sess, ip);
        if (!result.ok) return sendJson(res, 400, {ok:false, errors: result.errors});
        return sendJson(res, 200, {ok:true, coin: maskCoinSecrets(result.coin), note: 'Coin configuration updated.'});
      }
      if (m && method === 'DELETE') {
        if (!canWrite) return sendJson(res, 403, {ok:false, error:'Forbidden'});
        const result = runtime.deleteCoin(m[1], sess, ip);
        if (!result.ok) return sendJson(res, 400, {ok:false, errors: result.errors});
        return sendJson(res, 200, {ok:true});
      }
      m = p.match(/^\/api\/admin\/coins\/(\d+)\/activate$/);
      if (m && method === 'POST') {
        if (!canWrite) return sendJson(res, 403, {ok:false, error:'Forbidden'});
        const result = runtime.setActiveCoin(m[1], sess, ip);
        if (!result.ok) return sendJson(res, 400, {ok:false, errors: result.errors});
        return sendJson(res, 200, {ok:true, coin: maskCoinSecrets(result.coin), activeCoinId: result.coin.id});
      }
      m = p.match(/^\/api\/admin\/coins\/(\d+)\/test-rpc$/);
      if (m && method === 'POST') {
        if (!canWrite) return sendJson(res, 403, {ok:false, error:'Forbidden'});
        const coin = store.getCoin(m[1]);
        if (!coin) return sendJson(res, 404, {ok:false, error:'Coin not found'});
        let body = {}; try { body = await readBody(req); } catch (e) { return sendJson(res, 400, {ok:false, error:e.message}); }
        const target = body.target === 'backup' ? 'backup' : 'primary';
        const daemonConfig = body.daemon_config != null
          ? coinRpc.mergeDaemonConfig(body.daemon_config, coin.daemon_config)
          : coin.daemon_config;
        const endpoint = coinRpc.endpointForTarget(daemonConfig, target, (cfg.network && cfg.network.timeout) || 30000);
        if (!endpoint) return sendJson(res, 400, {ok:false, target, error:`No ${target} RPC endpoint is configured`});
        const test = await rpc.testConnection(endpoint);
        return sendJson(res, test.ok ? 200 : 502, {ok:test.ok, target, endpoint: coinRpc.safeUrl(endpoint.url), ...test});
      }
      if (p === '/api/admin/rpc/test' && method === 'POST') {
        if (!canWrite) return sendJson(res, 403, {ok:false, error:'Forbidden'});
        let body = {}; try { body = await readBody(req); } catch (e) { return sendJson(res, 400, {ok:false, error:e.message}); }
        const target = body.target === 'backup' ? 'backup' : 'primary';
        const daemonConfig = body.daemon_config || body;
        const endpoint = coinRpc.endpointForTarget(daemonConfig, target, (cfg.network && cfg.network.timeout) || 30000);
        if (!endpoint) return sendJson(res, 400, {ok:false, target, error:`No ${target} RPC endpoint is configured`});
        const test = await rpc.testConnection(endpoint);
        return sendJson(res, test.ok ? 200 : 502, {ok:test.ok, target, endpoint: coinRpc.safeUrl(endpoint.url), ...test});
      }

      if (p === '/api/admin/fees' && method === 'GET') {
        const settings = runtime.getSettings(true);
        const coins = runtime.getCoins(true).map(c=>({id:c.id,name:c.name,symbol:c.symbol,fee_percent:c.fee_percent,fee_enabled:c.fee_enabled, effective_fee: runtime.getEffectiveFee(c.id)}));
        return sendJson(res, 200, {ok:true, global: {fee: runtime.getGlobalFee(), fee_enabled: settings.fee_enabled !== false, configured_fee: Number(settings.global_pool_fee||0)}, coins, history: store.listFeeHistory ? store.listFeeHistory(200) : []});
      }
      if (p === '/api/admin/fees' && method === 'POST') {
        if (!canWrite) return sendJson(res, 403, {ok:false, error:'Forbidden'});
        let body; try { body = await readBody(req); } catch (e) { return sendJson(res, 400, {ok:false, error:e.message}); }
        const patch = {};
        if (body.global_fee != null || body.global_pool_fee != null) patch.global_pool_fee = Number(body.global_fee != null ? body.global_fee : body.global_pool_fee);
        if (body.fee_enabled != null) patch.fee_enabled = !!body.fee_enabled;
        const r = runtime.applySettingsPatch(patch, sess, ip);
        if (!r.ok) return sendJson(res, 400, {ok:false, errors: r.errors});
        if (Array.isArray(body.coin_fees)) {
          for (const cf of body.coin_fees) {
            if (!cf || cf.id == null) continue;
            runtime.updateCoin(cf.id, {fee_percent: cf.fee_percent, fee_enabled: cf.fee_enabled}, sess, ip);
          }
        }
        try { store.addAudit({user_id: sess.user_id, username: sess.username, category:'fee', action:'update_fees', details:{patch, coin_fees: body.coin_fees||[]}, ip}); } catch (_) {}
        return sendJson(res, 200, {ok:true, note: 'Fee settings saved to runtime configuration.'});
      }

      if (p === '/api/admin/settings' && method === 'GET') {
        const settings = runtime.sanitizeForAdmin(runtime.getSettings(true));
        return sendJson(res, 200, {ok:true, settings, yamlConfig: safeConfigForAdmin(), dbDriver: db.driver});
      }
      if (p === '/api/admin/settings' && method === 'POST') {
        if (!canWrite) return sendJson(res, 403, {ok:false, error:'Forbidden'});
        let body; try { body = await readBody(req); } catch (e) { return sendJson(res, 400, {ok:false, error:e.message}); }
        const patch = body && body.settings ? body.settings : body;
        const r = runtime.applySettingsPatch(patch || {}, sess, ip);
        if (!r.ok) return sendJson(res, 400, {ok:false, errors: r.errors});
        // refresh auth timeout if changed
        if (patch && (patch.session_timeout_minutes != null)) refreshAuthConfig();
        return sendJson(res, 200, {ok:true, settings: runtime.sanitizeForAdmin(runtime.getSettings(true))});
      }

      if (p === '/api/admin/logs' && method === 'GET') {
        const q2 = Object.fromEntries(q.entries());
        const type = q2.type || 'app';
        const items = store.queryLogs ? store.queryLogs({type, category: q2.category, level: q2.level, q: q2.q, from: q2.from, to: q2.to, limit: q2.limit, offset: q2.offset}) : [];
        return sendJson(res, 200, {ok:true, items, type});
      }
      if (p === '/api/admin/logs/clear' && method === 'POST') {
        if (!canWrite) return sendJson(res, 403, {ok:false, error:'Forbidden'});
        let body; try { body = await readBody(req); } catch (e) { return sendJson(res, 400, {ok:false, error:e.message}); }
        if (store.clearLogs) store.clearLogs({type: body.type || 'app', category: body.category});
        try { store.addAudit({user_id: sess.user_id, username: sess.username, category:'logs', action:'clear_logs', details:{type: body.type||'app', category: body.category||null}, ip}); } catch (_) {}
        return sendJson(res, 200, {ok:true});
      }

      if (p === '/api/admin/users' && method === 'GET') {
        if (!canManageUsers) return sendJson(res, 403, {ok:false, error:'Forbidden'});
        return sendJson(res, 200, {ok:true, users: store.listAdminUsers()});
      }
      if (p === '/api/admin/users' && method === 'POST') {
        if (!canManageUsers) return sendJson(res, 403, {ok:false, error:'Forbidden'});
        let body; try { body = await readBody(req); } catch (e) { return sendJson(res, 400, {ok:false, error:e.message}); }
        const username = String(body.username||'').trim();
        const password = String(body.password||'');
        let urole = String(body.role||'viewer').toLowerCase();
        if (urole === 'administrator') urole = 'admin';
        if (!username || !password) return sendJson(res, 400, {ok:false, error:'Username and password required'});
        if (password.length < 8) return sendJson(res, 400, {ok:false, error:'Password must be at least 8 characters'});
        if (!['superadmin','admin','viewer'].includes(urole)) return sendJson(res, 400, {ok:false, error:'Invalid role'});
        if (urole === 'superadmin' && !isSuper) return sendJson(res, 403, {ok:false, error:'Only super admin can create super admin'});
        if (store.getAdminUserByUsername(username)) return sendJson(res, 400, {ok:false, error:'Username already exists'});
        const user = store.createAdminUser({username, password_hash: cryptoUtil.hashPassword(password), role: urole});
        try { store.addAudit({user_id: sess.user_id, username: sess.username, category:'users', action:'create_user', details:{target: username, role: urole}, ip}); } catch (_) {}
        return sendJson(res, 200, {ok:true, user: {id:user.id, username:user.username, role:user.role}});
      }
      m = p.match(/^\/api\/admin\/users\/(\d+)$/);
      if (m && (method === 'PUT' || method === 'PATCH')) {
        if (!canManageUsers) return sendJson(res, 403, {ok:false, error:'Forbidden'});
        let body; try { body = await readBody(req); } catch (e) { return sendJson(res, 400, {ok:false, error:e.message}); }
        const target = store.getAdminUserById(m[1]);
        if (!target) return sendJson(res, 404, {ok:false, error:'User not found'});
        const fields = {};
        if (body.username != null) fields.username = String(body.username).trim();
        if (body.role != null) { let rr=String(body.role).toLowerCase(); if(rr==='administrator') rr='admin'; fields.role = rr; }
        if (body.password) {
          if (String(body.password).length < 8) return sendJson(res, 400, {ok:false, error:'Password must be at least 8 characters'});
          fields.password_hash = cryptoUtil.hashPassword(String(body.password));
        }
        if (fields.role === 'superadmin' && !isSuper) return sendJson(res, 403, {ok:false, error:'Only super admin can assign super admin role'});
        if (String(target.role) === 'superadmin' && !isSuper && fields.role && fields.role !== 'superadmin') return sendJson(res, 403, {ok:false, error:'Only super admin can modify super admin'});
        if (fields.username && fields.username !== target.username && store.getAdminUserByUsername(fields.username)) return sendJson(res, 400, {ok:false, error:'Username already exists'});
        const updated = store.updateAdminUser(target.id, fields);
        try { store.addAudit({user_id: sess.user_id, username: sess.username, category:'users', action:'update_user', details:{target: updated.username, changed: Object.keys(fields).map(k=>k==='password_hash'?'password':k)}, ip}); } catch (_) {}
        const {password_hash, ...safeUser} = updated;
        return sendJson(res, 200, {ok:true, user: safeUser});
      }
      if (m && method === 'DELETE') {
        if (!canManageUsers) return sendJson(res, 403, {ok:false, error:'Forbidden'});
        const target = store.getAdminUserById(m[1]);
        if (!target) return sendJson(res, 404, {ok:false, error:'User not found'});
        if (String(target.id) === String(sess.user_id)) return sendJson(res, 400, {ok:false, error:'Cannot delete your own account'});
        if (String(target.role) === 'superadmin' && !isSuper) return sendJson(res, 403, {ok:false, error:'Only super admin can delete super admin'});
        store.deleteAdminUser(target.id);
        try { store.addAudit({user_id: sess.user_id, username: sess.username, category:'users', action:'delete_user', details:{target: target.username}, ip}); } catch (_) {}
        return sendJson(res, 200, {ok:true});
      }

      if (p === '/api/admin/monitoring' && method === 'GET') {
        const st = snapshot(); const primary = activeCoinOf(runtime);
        const ov = primary && db.getCoinDashboardStats ? db.getCoinDashboardStats(primary.id) : db.getOverview();
        return sendJson(res, 200, {ok:true, monitoring: runtime.getSystemMonitoring({dbDriver: db.driver}), status: {
          backend: 'online', api: 'online', database: db.driver ? 'online':'offline',
          stratum: st.stratum && st.stratum.ok ? 'online':'warning', rpc: st.rpc && st.rpc.ok ? 'online':'warning',
          algorithm: st.algorithmReady ? 'online':'warning', pool: st.stratum && st.stratum.ok ? 'online':'warning'
        }, overview: ov, snapshot: st});
      }

      // Viewers may monitor these panels, but raw wallet addresses / txids and
      // worker names are only available to administrators.
      const maskForViewer = (rows) => canWrite ? rows : (rows || []).map((row) => {
        const r = {...row};
        if (r.address) r.address = maskAddress(r.address);
        if (r.txid) r.txid = maskAddress(r.txid);
        if (r.worker) r.worker = '(hidden)';
        return r;
      });
      if (p === '/api/admin/payments' && method === 'GET') {
        return sendJson(res, 200, {ok:true, payments: maskForViewer(db.getPayments(500))});
      }
      if (p === '/api/admin/miners' && method === 'GET') {
        return sendJson(res, 200, {ok:true, miners: maskForViewer(db.getMiners(500))});
      }
      if (p === '/api/admin/workers' && method === 'GET') {
        return sendJson(res, 200, {ok:true, workers: maskForViewer(db.getWorkers(1000))});
      }

      return sendJson(res, 404, {ok:false, error:'Admin endpoint not found'});
    }

    return false; // not handled
  }

  return async function handleBackendRequest(req, res) {
    const parsed = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const p = parsed.pathname || '/';
    try {
      if (p.startsWith('/api/')) {
        const handled = await handleApi(req, res, parsed);
        if (handled !== false) return;
        return sendJson(res, 404, {ok:false, error:'Not found'});
      }
      return false;
    } catch (e) {
      logger.error('dashboard', 'Request error: %s', [e && e.message]);
      try { sendJson(res, 500, {ok:false, error:'Internal server error'}); } catch (_) {}
    }
  };
}

module.exports = {createHandler, deriveSessionToken};
