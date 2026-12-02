'use strict';

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

// Tokenless worker protocol versions. Version 1 is the compatibility window
// (legacy tokens are ignored there); version 2 forbids legacy tokens entirely.
const WORKER_PROTOCOL_CURRENT = 2;
const WORKER_PROTOCOL_MIN = 1;

// Minimal .env loader (no extra dependency). Existing process environment
// values win, so systemd/shell overrides still take precedence.
function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  let raw;
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch (_) { return; }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const key = match[1];
    if (process.env[key] != null) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

function substituteEnv(value) {
  if (typeof value === 'string') {
    // Supports ${VAR} and ${VAR:-fallback} (fallback used when unset/empty).
    return value.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g, (_, name, fallback) => {
      const current = process.env[name];
      return (current != null && current !== '') ? current : (fallback || '');
    });
  }
  if (Array.isArray(value)) return value.map(substituteEnv);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = substituteEnv(v);
    return out;
  }
  return value;
}

function deepMerge(base, extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return extra === undefined ? base : extra;
  const out = {...base};
  for (const [k, v] of Object.entries(extra)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

const defaults = {
  pool: {name: 'PhantomX Pool', enabled: true, public_host: 'pool.phantomx.biz.id'},
  // PhantomX node RPC (testnet 18740; Admin Panel coin config is authoritative).
  network: {protocol: 'phantomx', rpc_url: 'http://127.0.0.1:18740', rpc_user: '', rpc_password: '', timeout: 30000},
  // Local-only defaults. Public binds must be explicit and then require signed
  // Core identity, operator-managed secrets, and no private speed-test clients.
  stratum: {host: '127.0.0.1', port: 3333, tls: false},
  // Upstream PHR-256-YP source is retained because PhantomX CLI requires -a phr256yp.
  algorithm: {name: 'phr-256-yp', source: './algorithm/phr-256-yp', helper_path: '', helper_threads: 2, verify_shares: true},
  mining: {
    min_difficulty: 1, max_difficulty: 1000000, default_difficulty: 256,
    vardiff: true, target_share_time: 15, retarget_time: 60, variance_percent: 30, max_jump_percent: 100,
    max_connections: 2000, max_connections_per_ip: 100, login_timeout_sec: 20,
    // Solo mining is outside the approved PhantomX pool-mining scope. It is
    // disabled by default and must never be activated for PhantomX PoI pools.
    solo_enabled: false,
  },
  rewards: {scheme: 'PPLNS', pool_fee: 1.0, minimum_payout: 0.01, pplns_window: 2.0},
  // PoI contributor settlement cycle. One batched sendmany transaction pays
  // all eligible contributors and verifiers at the configured interval. The confirmation
  // target selects the batch fee: 2 = 0.1, 4 = 0.01, 6 = 0.001 coin.
  // Reward maturity remains 100 confirmations.
  payouts: {interval_ms: 10 * 60 * 1000, confirmation_target: 6},
  // PoI session verification shared with the PhantomX node. The session token
  // is SHA256("<secret>|<worker_id>|<epoch>|<evidence_hash_hex>"). The Ed25519
  // verifier/aggregator keys are used to build the certificate required by
  // poi_session_heartbeat; empty defaults force operators to configure real keys.
  verification: {
    enabled: true,
    require_active_pool_session: true,
    // Submit verifier attestations for pool-authorized blocks after each
    // accepted PoI share. The node enforces the finality quorum.
    finalize_blocks: true,
    session_shared_secret: 'local-dev-session-secret',
    // Authenticates pool-observed throughput attestations to Core. It must
    // match Core pool.measurement_shared_secret; empty falls back to the
    // session shared secret above.
    measurement_shared_secret: '',
    min_quorum: 1,
    verifier_pubkey: '',
    verifier_secret_hex: '',
    aggregator_pubkey: '',
    aggregator_secret_hex: '',
    // PhantomX Core requires this token as a named param on aggregator and
    // certificate writes. PHANTOMX_ADMIN_TOKEN is accepted as an override.
    admin_token: '',
    // Ed25519 seed bound to the pool reward address in Core. Public binds
    // require this; local harness runs may leave it empty and Core must then
    // explicitly allow unsigned dev identities.
    core_identity_seed_hex: '',
    // Number of verifier attestations submitted to the aggregator. The node
    // engine accepts only certificates with at least two distinct verifiers.
    verifier_count: 1,
  },
  security_services: {
    enabled: false,
    policy_authority_url: '',
    policy_trusted_pubkey_hex: '',
    stake_verifier_url: '',
    audit_sink_url: '',
    require_mtls: false,
    ca_file: '',
    client_cert_file: '',
    client_key_file: '',
    timeout_ms: 5000,
    require_policy_authority: false,
    require_stake_verifier: false,
    require_audit_sink: false,
    // Durable producer-side audit spool. Events are fsynced locally before
    // delivery and retried until the audit sink acknowledges them.
    audit_spool_path: './data/security/audit-spool.jsonl',
    audit_state_path: './data/security/audit-spool-state.json',
    audit_spool_max_events: 100000,
    audit_compact_after: 1000,
    audit_flush_interval_ms: 1000,
    audit_max_retry_ms: 60000,
  },
  // Rolling-window contribution metrics. Cumulative totals are accounting
  // only; live rates are derived from accepted units/shares in the window.
  metrics: {
    poi_rate_window_seconds: 300,
    share_rate_window_seconds: 300,
    network_rate_window_seconds: 300,
    cumulative_units_as_speed: false,
    network_poi_rate_enabled: true,
    network_poi_target_enabled: true,
    target_block_interval_seconds: 60,
    // A contribution share represents one contribution interval. Rejecting
    // faster submissions stops rapid start/stop cycles from minting accounting
    // entries that do not correspond to any real contribution time.
    min_share_interval_seconds: 50,
  },
  database: {type: 'sqlite', path: './data/database/pool.db'},
  // Worker-facing PoI protocol policy. max_clock_skew_ms/challenge_ttl_ms are
  // advertised for clients; request bodies are capped at max_request_bytes.
  worker_protocol: {
    current_version: WORKER_PROTOCOL_CURRENT,
    min_version: WORKER_PROTOCOL_MIN,
    legacy_token_cutover_height: 8000,
    max_request_bytes: 16384,
    max_clock_skew_ms: 300000,
    challenge_ttl_ms: 120000,
  },
  dashboard: {enabled: true, host: '127.0.0.1', port: 3000, auth: {enabled: false, user: 'admin', password_hash: ''}},
  // Private/loopback speed-test clients are a local-harness-only exception.
  // loadConfig() refuses to combine this with a public bind address.
  speedtest: {allow_private_clients: false},
  logging: {level: 'info', file: './data/logs/pool.log'},
};

function isLoopbackBind(host) {
  const h = String(host || '').trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

// Public pools must sign their Core participant identity. The isolated harness
// is the only place where unsigned_local_harness is allowed.
const CORE_IDENTITY_SEED_PATTERN = /^[0-9a-fA-F]{64}$/;

function coreIdentitySeedHex(cfg) {
  const configured = cfg && cfg.verification && cfg.verification.core_identity_seed_hex;
  const raw = configured != null && String(configured).trim() !== ''
    ? configured
    : process.env.PHX_CORE_IDENTITY_SEED_HEX;
  return raw == null ? '' : String(raw).trim();
}

function hasValidCoreIdentitySeed(cfg) {
  return CORE_IDENTITY_SEED_PATTERN.test(coreIdentitySeedHex(cfg));
}

function coreIdentityMode(cfg) {
  return hasValidCoreIdentitySeed(cfg) ? 'signed' : 'unsigned_local_harness';
}

function validatePublicDeployment(cfg) {
  const publicBind = [cfg.dashboard.host, cfg.stratum.host].some((host) => !isLoopbackBind(host));
  const allowPrivate = !!cfg.speedtest.allow_private_clients || process.env.PHX_SPEEDTEST_ALLOW_PRIVATE === 'true';
  if (allowPrivate && publicBind) {
    throw new Error('speedtest.allow_private_clients may only be enabled when dashboard.host and stratum.host are loopback (local harness only)');
  }
  if (publicBind && !hasValidCoreIdentitySeed(cfg)) {
    throw new Error('public bind requires a valid 32-byte Ed25519 Core identity seed: set verification.core_identity_seed_hex or PHX_CORE_IDENTITY_SEED_HEX; unsigned_local_harness is local-only');
  }
  if (publicBind && String(cfg.verification.session_shared_secret || '') === defaults.verification.session_shared_secret) {
    throw new Error('public bind requires an operator-managed verification.session_shared_secret; the local development default is not permitted');
  }
  const requiredKeys = ['verifier_pubkey', 'verifier_secret_hex', 'aggregator_pubkey', 'aggregator_secret_hex'];
  for (const key of requiredKeys) {
    if (publicBind && !String((cfg.verification || {})[key] || '').trim()) {
      throw new Error(`public bind requires verification.${key}; local harness defaults are not permitted`);
    }
  }
  const security = cfg.security_services || {};
  const mtlsRequired = truthyForConfig(security.require_mtls);
  if (publicBind && truthyForConfig(security.enabled) && !mtlsRequired) {
    throw new Error('public bind with security services requires security_services.require_mtls=true');
  }
  if (mtlsRequired) {
    for (const key of ['policy_authority_url', 'stake_verifier_url', 'audit_sink_url']) {
      const endpoint = String(security[key] || '').trim();
      if (endpoint && new URL(endpoint).protocol !== 'https:') {
        throw new Error(`security_services.${key} must use https when mTLS is required`);
      }
    }
    for (const key of ['ca_file', 'client_cert_file', 'client_key_file']) {
      if (!String(security[key] || '').trim()) {
        throw new Error(`mTLS requires security_services.${key}`);
      }
    }
  }
  if (publicBind && truthyForConfig(security.enabled)) {
    if (truthyForConfig(security.require_policy_authority) && (!security.policy_authority_url || !security.policy_trusted_pubkey_hex)) {
      throw new Error('public bind requires security_services.policy_authority_url and policy_trusted_pubkey_hex');
    }
    if (truthyForConfig(security.require_stake_verifier) && !security.stake_verifier_url) {
      throw new Error('public bind requires security_services.stake_verifier_url');
    }
    if (truthyForConfig(security.require_audit_sink) && !security.audit_sink_url) {
      throw new Error('public bind requires security_services.audit_sink_url');
    }
  }
  return {ok: true, public: publicBind, identity_mode: coreIdentityMode(cfg)};
}

function truthyForConfig(value) {
  return value === true || value === 'true' || Number(value) === 1;
}

function resolvePath(root, p) {
  if (!p) return p;
  if (path.isAbsolute(p)) return p;
  return path.resolve(root, p);
}

function loadConfig(configPath) {
  const root = path.resolve(path.dirname(configPath), '..');
  loadEnvFile(path.join(root, '.env'));
  let fileCfg = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8');
    fileCfg = yaml.load(raw) || {};
  }
  fileCfg = substituteEnv(fileCfg);
  const cfg = deepMerge(defaults, fileCfg);
  // Allow runtime overrides when the YAML file omits verification keys.
  // An explicit value in the config file always wins.
  if (!(fileCfg.verification && fileCfg.verification.session_shared_secret != null) && process.env.PHX_SESSION_SHARED_SECRET) {
    cfg.verification.session_shared_secret = process.env.PHX_SESSION_SHARED_SECRET;
  }
  if (!(fileCfg.verification && fileCfg.verification.measurement_shared_secret != null) && process.env.PHX_MEASUREMENT_SECRET) {
    cfg.verification.measurement_shared_secret = process.env.PHX_MEASUREMENT_SECRET;
  }
  const secretEnvOverrides = {
    verifier_pubkey: 'PHX_VERIFIER_PUBKEY',
    verifier_secret_hex: 'PHX_VERIFIER_SECRET_HEX',
    aggregator_pubkey: 'PHX_AGGREGATOR_PUBKEY',
    aggregator_secret_hex: 'PHX_AGGREGATOR_SECRET_HEX',
    core_identity_seed_hex: 'PHX_CORE_IDENTITY_SEED_HEX',
  };
  for (const [key, envName] of Object.entries(secretEnvOverrides)) {
    if (!(fileCfg.verification && fileCfg.verification[key] != null) && process.env[envName]) {
      cfg.verification[key] = process.env[envName];
    }
  }
  const securityEnvOverrides = {
    policy_authority_url: 'PHX_POLICY_AUTHORITY_URL',
    policy_trusted_pubkey_hex: 'PHX_POLICY_TRUSTED_PUBKEY_HEX',
    stake_verifier_url: 'PHX_STAKE_VERIFIER_URL',
    audit_sink_url: 'PHX_AUDIT_SINK_URL',
    ca_file: 'PHX_SECURITY_SERVICES_CA_FILE',
    client_cert_file: 'PHX_SECURITY_SERVICES_CLIENT_CERT_FILE',
    client_key_file: 'PHX_SECURITY_SERVICES_CLIENT_KEY_FILE',
  };
  for (const [key, envName] of Object.entries(securityEnvOverrides)) {
    if (process.env[envName] && (!fileCfg.security_services || fileCfg.security_services[key] == null)) {
      cfg.security_services[key] = process.env[envName];
    }
  }
  if (!(fileCfg.security_services && fileCfg.security_services.require_mtls != null) &&
      process.env.PHX_SECURITY_SERVICES_REQUIRE_MTLS != null) {
    cfg.security_services.require_mtls = process.env.PHX_SECURITY_SERVICES_REQUIRE_MTLS;
  }
  cfg._root = root;
  cfg._configPath = path.resolve(configPath);
  // resolve paths
  cfg.algorithm.source = resolvePath(root, cfg.algorithm.source);
  if (cfg.algorithm.helper_path) cfg.algorithm.helper_path = resolvePath(root, cfg.algorithm.helper_path);
  cfg.database.path = resolvePath(root, cfg.database.path);
  cfg.logging.file = resolvePath(root, cfg.logging.file);
  for (const key of ['ca_file', 'client_cert_file', 'client_key_file']) {
    if (cfg.security_services[key]) {
      cfg.security_services[key] = resolvePath(root, cfg.security_services[key]);
    }
  }

  cfg.public_deployment = validatePublicDeployment(cfg);
  return cfg;
}

module.exports = {
  loadConfig,
  substituteEnv,
  defaults,
  WORKER_PROTOCOL_CURRENT,
  WORKER_PROTOCOL_MIN,
  coreIdentitySeedHex,
  hasValidCoreIdentitySeed,
  coreIdentityMode,
  validatePublicDeployment,
};
