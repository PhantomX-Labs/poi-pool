'use strict';

// Helpers for per-coin node RPC configuration.
//
// Every coin keeps its own node connection in `daemon_config` so an operator
// can move a coin to a backup node from the Admin Panel without editing files
// or restarting the pool. Both the primary and the backup endpoint may carry
// their own URL, username, password and timeout.

const SECRET_KEYS = [
  'rpc_password',
  'backup_rpc_password',
  'password',
  'backup_password',
  'secret',
  'api_secret',
  'api_key',
  'wallet_password',
  'private_key',
  'backup_private_key',
  'mnemonic',
  'seed',
];

function text(value) {
  return value == null ? '' : String(value).trim();
}

function timeoutValue(value, fallback) {
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return Math.round(n);
  return fallback;
}

function normalizeUrl(value) {
  let url = text(value);
  if (!url) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = 'http://' + url;
  return url;
}

function safeUrl(value) {
  const url = normalizeUrl(value);
  if (!url) return '';
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString().replace(/\/$/, '') || parsed.toString();
  } catch (_) {
    return '';
  }
}

function isHttpUrl(value) {
  if (!value) return false;
  try {
    const parsed = new URL(normalizeUrl(value));
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

function endpointFromConfig(daemonConfig, which, fallbackTimeout) {
  const dc = daemonConfig && typeof daemonConfig === 'object' ? daemonConfig : {};
  const backup = which === 'backup';
  const prefix = backup ? 'backup_' : '';
  const url = normalizeUrl(
    dc[prefix + 'rpc_url'] ||
    dc[prefix + 'url'] ||
    (backup ? dc.backup_rpc_url : dc.url)
  );
  if (!url) return null;
  const user = text(dc[prefix + 'rpc_user'] || dc[prefix + 'user']);
  const password = text(dc[prefix + 'rpc_password'] || dc[prefix + 'password']);
  const timeout = timeoutValue(dc[prefix + 'rpc_timeout'] || dc[prefix + 'timeout'], fallbackTimeout || 30000);
  return {label: backup ? 'backup' : 'primary', url, user, password, timeout};
}

function failoverMode(daemonConfig) {
  const dc = daemonConfig && typeof daemonConfig === 'object' ? daemonConfig : {};
  const raw = text(dc.failover_mode || dc.mode).toLowerCase();
  if (['auto', 'primary', 'backup'].includes(raw)) return raw;
  // Legacy: `auto_failover: false` meant "primary only".
  if (dc.auto_failover === false) return 'primary';
  return 'auto';
}

function endpointsFor(daemonConfig, fallbackTimeout) {
  const primary = endpointFromConfig(daemonConfig, 'primary', fallbackTimeout);
  const backup = endpointFromConfig(daemonConfig, 'backup', fallbackTimeout);
  const mode = failoverMode(daemonConfig);
  let list;
  if (mode === 'primary') list = [primary];
  else if (mode === 'backup') list = [backup];
  else list = [primary, backup];

  const seen = new Set();
  return list.filter((ep) => {
    if (!ep) return false;
    const key = `${ep.url}\u0001${ep.user}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function endpointForTarget(daemonConfig, target, fallbackTimeout) {
  if (target === 'backup') return endpointFromConfig(daemonConfig, 'backup', fallbackTimeout);
  if (target === 'primary') return endpointFromConfig(daemonConfig, 'primary', fallbackTimeout);
  return endpointsFor(daemonConfig, fallbackTimeout)[0] || null;
}

// Builds the object consumed by lib/rpc.js. `cfg.network` keeps the legacy
// flat fields for compatibility while `endpoints` carries the ordered list.
function networkFromCoin(coin, baseNetwork) {
  const base = baseNetwork || {};
  const dc = coin && coin.daemon_config ? coin.daemon_config : {};
  let endpoints = endpointsFor(dc, base.timeout);
  if (!endpoints.length && base.rpc_url) {
    endpoints = [{
      label: 'primary',
      url: normalizeUrl(base.rpc_url),
      user: text(base.rpc_user),
      password: text(base.rpc_password),
      timeout: timeoutValue(base.timeout, 30000),
    }];
  }
  const first = endpoints[0] || null;
  // Preserve the RPC protocol so the pool uses PhantomX read-only sync mode
  // instead of calling PoW getblocktemplate on a pool-authorized daemon.
  const protocol = text(dc.rpc_protocol || dc.protocol || base.protocol || base.rpc_type).toLowerCase();
  return {
    // Preserve the configured network identity. Callers such as the stratum
    // runtime replace cfg.network with this object; dropping these fields made
    // downstream PoI certificate helpers fall back to "mainnet".
    network: base.network,
    network_id: base.network_id,
    endpoints,
    timeout: first ? first.timeout : timeoutValue(base.timeout, 30000),
    rpc_url: first ? first.url : '',
    rpc_user: first ? first.user : '',
    rpc_password: first ? first.password : '',
    failover_mode: failoverMode(dc),
    protocol,
    rpc_type: protocol,
  };
}

function maskDaemonConfig(daemonConfig) {
  const out = Object.assign({}, (daemonConfig && typeof daemonConfig === 'object') ? daemonConfig : {});
  for (const key of SECRET_KEYS) {
    if (out[key] != null && out[key] !== '') out[key] = '***';
  }
  return out;
}

// Keeps an existing secret when the admin form sends the mask back (the UI
// never receives or re-sends the plaintext value).
function mergeMasked(incoming, existing) {
  const out = Object.assign({}, (existing && typeof existing === 'object') ? existing : {}, (incoming && typeof incoming === 'object') ? incoming : {});
  for (const key of SECRET_KEYS) {
    if (out[key] === '***') out[key] = (existing && existing[key]) || '';
  }
  return out;
}

function mergeDaemonConfig(incoming, existing) {
  return mergeMasked(incoming, existing);
}

function normalizeDaemonConfig(input) {
  const dc = Object.assign({}, (input && typeof input === 'object') ? input : {});
  if (dc.rpc_url != null) dc.rpc_url = normalizeUrl(dc.rpc_url);
  if (dc.backup_rpc_url != null) dc.backup_rpc_url = normalizeUrl(dc.backup_rpc_url);
  if (dc.rpc_user != null) dc.rpc_user = text(dc.rpc_user);
  if (dc.backup_rpc_user != null) dc.backup_rpc_user = text(dc.backup_rpc_user);
  if (dc.rpc_password != null) dc.rpc_password = String(dc.rpc_password);
  if (dc.backup_rpc_password != null) dc.backup_rpc_password = String(dc.backup_rpc_password);
  if (dc.rpc_timeout !== '' && dc.rpc_timeout != null) dc.rpc_timeout = timeoutValue(dc.rpc_timeout, 30000);
  if (dc.backup_rpc_timeout !== '' && dc.backup_rpc_timeout != null) dc.backup_rpc_timeout = timeoutValue(dc.backup_rpc_timeout, 30000);
  dc.failover_mode = failoverMode(dc);
  return dc;
}

function validateDaemonConfig(input) {
  const dc = input && typeof input === 'object' ? input : {};
  const errors = [];
  const primaryUrl = dc.rpc_url || dc.url;
  const backupUrl = dc.backup_rpc_url || dc.backup_url;
  if (primaryUrl && !isHttpUrl(primaryUrl)) errors.push('rpc_url must be an http(s) URL');
  if (backupUrl && !isHttpUrl(backupUrl)) errors.push('backup_rpc_url must be an http(s) URL');
  if (dc.rpc_timeout != null && dc.rpc_timeout !== '') {
    const n = Number(dc.rpc_timeout);
    if (!Number.isFinite(n) || n <= 0) errors.push('rpc_timeout must be a positive number');
  }
  if (dc.backup_rpc_timeout != null && dc.backup_rpc_timeout !== '') {
    const n = Number(dc.backup_rpc_timeout);
    if (!Number.isFinite(n) || n <= 0) errors.push('backup_rpc_timeout must be a positive number');
  }
  const mode = text(dc.failover_mode || dc.mode).toLowerCase();
  if (mode && !['auto', 'primary', 'backup'].includes(mode)) errors.push('failover_mode must be auto, primary, or backup');
  if (mode === 'backup' && !backupUrl) errors.push('backup_rpc_url is required when failover_mode is backup');
  return errors;
}

module.exports = {
  SECRET_KEYS,
  normalizeUrl,
  safeUrl,
  isHttpUrl,
  endpointFromConfig,
  endpointForTarget,
  endpointsFor,
  failoverMode,
  networkFromCoin,
  maskDaemonConfig,
  mergeMasked,
  mergeDaemonConfig,
  normalizeDaemonConfig,
  validateDaemonConfig,
};
