'use strict';

const os = require('os');
const logger = require('../logger');
const coinRpc = require('../coin_rpc');

class RuntimeManager {
  constructor(baseCfg, store) {
    this.baseCfg = baseCfg;
    // Keep an immutable copy of the file-based network config. The stratum
    // runtime replaces cfg.network with the active coin's endpoints, so the
    // fallback source must not be the same (mutated) object.
    this.baseNetwork = JSON.parse(JSON.stringify((baseCfg && baseCfg.network) || {}));
    this.store = store;
    this.cache = {settings: null, coins: null, at: 0};
    this.ttlMs = 1500;
    this.listeners = new Set();
  }

  invalidate() {
    this.cache.at = 0;
    for (const fn of this.listeners) { try { fn(); } catch (_) {} }
  }
  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  refresh(force = false) {
    if (!force && this.cache.settings && (Date.now() - this.cache.at) < this.ttlMs) return;
    this.cache.settings = this.store.getAllSettings();
    this.cache.coins = this.store.listCoins();
    this.cache.at = Date.now();
  }
  getSettings(force = false) { this.refresh(force); return this.cache.settings || {}; }
  getCoins(force = false) { this.refresh(force); return this.cache.coins || []; }
  getEnabledCoins() { return this.getCoins().filter(c => c.enabled); }

  // The coin the stratum/mining runtime should serve. `active_coin_id` is set
  // from the Admin Panel so operators can switch coins (or a coin's node)
  // without editing files.
  getActiveCoin() {
    const settings = this.getSettings();
    const coins = this.getCoins();
    const id = settings.active_coin_id;
    if (id != null && id !== '') {
      const selected = coins.find(c => String(c.id) === String(id));
      if (selected && selected.enabled) return selected;
    }
    return coins.find(c => c.enabled) || coins[0] || null;
  }

  getNetworkConfig(coin) {
    const target = coin || this.getActiveCoin();
    return coinRpc.networkFromCoin(target, this.baseNetwork);
  }

  getCoinBySymbolOrId(idOrSymbol) {
    if (idOrSymbol == null) return null;
    const needle = String(idOrSymbol).trim();
    if (!needle) return null;
    const upper = needle.toUpperCase();
    return this.getCoins().find(c => String(c.id) === needle || String(c.symbol || '').toUpperCase() === upper) || null;
  }

  getGlobalFee() {
    const s = this.getSettings();
    const feeEnabled = s.fee_enabled !== false;
    if (!feeEnabled) return 0;
    return Number(s.global_pool_fee != null ? s.global_pool_fee : (this.baseCfg.rewards && this.baseCfg.rewards.pool_fee) || 0);
  }

  getEffectiveFee(coinIdOrSymbol = null) {
    const s = this.getSettings();
    if (s.fee_enabled === false) return 0;
    const globalFee = this.getGlobalFee();
    if (coinIdOrSymbol == null) return globalFee;
    const coin = this.getCoins().find(c => String(c.id) === String(coinIdOrSymbol) || String(c.symbol).toUpperCase() === String(coinIdOrSymbol).toUpperCase());
    if (!coin) return globalFee;
    if (coin.fee_enabled === false) return 0;
    if (coin.fee_percent != null && coin.fee_percent !== '' && !Number.isNaN(Number(coin.fee_percent))) return Number(coin.fee_percent);
    return globalFee;
  }

  getPublicConfig() {
    const s = this.getSettings();
    const active = this.getActiveCoin();
    const coins = this.getCoins().map(c => ({
      id: c.id, name: c.name, symbol: c.symbol, logo: c.logo, algorithm: c.algorithm, enabled: c.enabled,
      pool_address: c.pool_address, pool_port: c.pool_port,
      pool_fee: this.getEffectiveFee(c.id), min_payout: c.min_payout,
      explorer_url: c.explorer_url || '',
      status: c.enabled ? 'online' : 'disabled',
      active: !!active && String(active.id) === String(c.id),
      visibility: c.public_visibility || {},
    }));
    return {
      website_name: s.website_name,
      website_description: s.website_description,
      website_logo: s.website_logo,
      maintenance_mode: !!s.maintenance_mode,
      global_pool_fee: this.getGlobalFee(),
      minimum_payout: s.minimum_payout,
      default_currency: s.default_currency || 'USD',
      coins,
    };
  }

  validateSettingsPatch(patch) {
    const errors = [];
    if (patch.global_pool_fee != null) {
      const v = Number(patch.global_pool_fee);
      if (Number.isNaN(v) || v < 0 || v > 100) errors.push('global_pool_fee must be between 0 and 100');
    }
    if (patch.minimum_payout != null) {
      const v = Number(patch.minimum_payout);
      if (Number.isNaN(v) || v < 0) errors.push('minimum_payout must be >= 0');
    }
    if (patch.payout_confirmation_target != null && ![2, 4, 6].includes(Number(patch.payout_confirmation_target))) {
      errors.push('payout_confirmation_target must be 2, 4, or 6');
    }
    if (patch.website_name != null && !String(patch.website_name).trim()) errors.push('website_name is required');
    if (patch.session_timeout_minutes != null) {
      const v = Number(patch.session_timeout_minutes);
      if (Number.isNaN(v) || v < 5 || v > 1440) errors.push('session_timeout_minutes must be 5-1440');
    }
    return errors;
  }

  sanitizeForAdmin(settings) {
    const clone = JSON.parse(JSON.stringify(settings || {}));
    // redact sensitive nested values
    if (clone.api_config && clone.api_config.secret) clone.api_config.secret = '***';
    if (clone.api_config && clone.api_config.key) clone.api_config.key = '***';
    if (clone.daemon_connection_settings) {
      for (const k of ['rpc_password','password','secret','api_secret','wallet_password']) {
        if (clone.daemon_connection_settings[k]) clone.daemon_connection_settings[k] = '***';
      }
    }
    return clone;
  }

  applySettingsPatch(patch, actor, ip) {
    const errors = this.validateSettingsPatch(patch);
    if (errors.length) return {ok: false, errors};
    const current = this.getSettings(true);
    // fee history for global fee change
    if (patch.global_pool_fee != null && Number(patch.global_pool_fee) !== Number(current.global_pool_fee)) {
      this.store.addFeeHistory({scope: 'global', old_fee: Number(current.global_pool_fee||0), new_fee: Number(patch.global_pool_fee), changed_by: actor && actor.username || 'system', active: patch.fee_enabled !== false});
    }
    if (patch.fee_enabled != null && !!patch.fee_enabled !== !!(current.fee_enabled !== false)) {
      this.store.addFeeHistory({scope: 'global_toggle', old_fee: this.getGlobalFee(), new_fee: patch.fee_enabled ? Number(patch.global_pool_fee != null ? patch.global_pool_fee : current.global_pool_fee||0) : 0, changed_by: actor && actor.username || 'system', active: !!patch.fee_enabled});
    }
    const keys = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      this.store.setSetting(k, v);
      keys.push(k);
    }
    this.invalidate();
    try { this.store.addAudit({user_id: actor && actor.id, username: actor && actor.username, category: 'configuration', action: 'update_settings', details: {keys}, ip}); } catch (_) {}
    logger.info('config', 'Settings updated by %s: %s', [actor && actor.username || 'system', keys.join(',')]);
    return {ok: true};
  }

  validateCoin(data, isUpdate = false) {
    const errors = [];
    if (!isUpdate || data.name != null) if (!String(data.name || '').trim()) errors.push('Coin name is required');
    if (!isUpdate || data.symbol != null) if (!String(data.symbol || '').trim()) errors.push('Coin symbol is required');
    if (data.fee_percent != null) { const v = Number(data.fee_percent); if (Number.isNaN(v) || v < 0 || v > 100) errors.push('fee_percent must be 0-100'); }
    if (data.min_payout != null) { const v = Number(data.min_payout); if (Number.isNaN(v) || v < 0) errors.push('min_payout must be >= 0'); }
    if (data.pool_port != null && data.pool_port !== '') { const v = Number(data.pool_port); if (Number.isNaN(v) || v < 0 || v > 65535) errors.push('pool_port invalid'); }
    for (const key of ['explorer_url', 'network_stats_api']) {
      if (data[key] != null && String(data[key]).trim()) {
        const v = String(data[key]).trim();
        if (!/^https?:\/\//i.test(v)) errors.push(key + ' must be an http(s) URL');
      }
    }
    if (data.daemon_config != null) {
      for (const err of coinRpc.validateDaemonConfig(data.daemon_config)) errors.push('daemon_config: ' + err);
    }
    return errors;
  }

  createCoin(data, actor, ip) {
    const payload = Object.assign({}, data || {});
    payload.daemon_config = coinRpc.normalizeDaemonConfig(payload.daemon_config);
    const errors = this.validateCoin(payload, false);
    if (errors.length) return {ok:false, errors};
    const coin = this.store.createCoin(payload);
    this.store.addFeeHistory({scope:'coin', coin_id: coin.id, coin_symbol: coin.symbol, old_fee: 0, new_fee: Number(coin.fee_percent||0), changed_by: actor&&actor.username, active: coin.fee_enabled});
    this.invalidate();
    this.store.addAudit({user_id: actor&&actor.id, username: actor&&actor.username, category:'coin', action:'create_coin', details:{id: coin.id, symbol: coin.symbol, name: coin.name}, ip});
    return {ok:true, coin};
  }
  updateCoin(id, data, actor, ip) {
    const existing = this.store.getCoin(id);
    if (!existing) return {ok:false, errors:['Coin not found']};
    const incoming = Object.assign({}, data || {});
    // Preserve stored secrets when the admin form sends the masked value back.
    if (incoming.daemon_config != null) {
      incoming.daemon_config = coinRpc.mergeDaemonConfig(incoming.daemon_config, existing.daemon_config);
      incoming.daemon_config = coinRpc.normalizeDaemonConfig(incoming.daemon_config);
    }
    if (incoming.wallet_config != null) {
      incoming.wallet_config = coinRpc.mergeMasked(incoming.wallet_config, existing.wallet_config);
    }
    const errors = this.validateCoin(incoming, true);
    if (errors.length) return {ok:false, errors};
    const coin = this.store.updateCoin(id, incoming);
    if (incoming.fee_percent != null && Number(incoming.fee_percent) !== Number(existing.fee_percent)) {
      this.store.addFeeHistory({scope:'coin', coin_id: coin.id, coin_symbol: coin.symbol, old_fee: Number(existing.fee_percent||0), new_fee: Number(coin.fee_percent||0), changed_by: actor&&actor.username, active: coin.fee_enabled});
    }
    this.invalidate();
    this.store.addAudit({user_id: actor&&actor.id, username: actor&&actor.username, category:'coin', action:'update_coin', details:{id: coin.id, symbol: coin.symbol, changed: Object.keys(incoming)}, ip});
    return {ok:true, coin};
  }
  deleteCoin(id, actor, ip) {
    const existing = this.store.getCoin(id);
    if (!existing) return {ok:false, errors:['Coin not found']};
    this.store.deleteCoin(id);
    this.invalidate();
    this.store.addAudit({user_id: actor&&actor.id, username: actor&&actor.username, category:'coin', action:'delete_coin', details:{id: existing.id, symbol: existing.symbol, name: existing.name}, ip});
    return {ok:true};
  }

  setActiveCoin(id, actor, ip) {
    const coin = this.store.getCoin(id);
    if (!coin) return {ok:false, errors:['Coin not found']};
    if (!coin.enabled) return {ok:false, errors:['Enable the coin before making it active']};
    this.store.setSetting('active_coin_id', Number(coin.id));
    this.invalidate();
    this.store.addAudit({user_id: actor&&actor.id, username: actor&&actor.username, category:'coin', action:'activate_coin', details:{id: coin.id, symbol: coin.symbol, name: coin.name}, ip});
    logger.info('config', 'Active coin switched to %s (%s) by %s', [coin.symbol, coin.name, actor && actor.username || 'system']);
    return {ok:true, coin};
  }

  getSystemMonitoring(extra = {}) {
    const mem = process.memoryUsage();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    return {
      cpu: {loadavg: os.loadavg(), cores: os.cpus().length},
      ram: {total: totalMem, free: freeMem, used: totalMem - freeMem, usagePercent: totalMem ? ((totalMem - freeMem) / totalMem * 100) : 0, process: mem},
      disk: {note: 'Detailed disk metrics depend on platform tools; process/data directory accessible.'},
      uptime: {system: os.uptime(), process: process.uptime()},
      platform: os.platform(), arch: os.arch(), hostname: os.hostname(), node: process.version,
      ...extra,
    };
  }
}

module.exports = {RuntimeManager};
