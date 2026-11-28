'use strict';

const fs = require('fs');
const path = require('path');
const logger = require('./logger');
const db = require('./db');
const {StratumServer} = require('./stratum');
const {state} = require('./state');
const netutil = require('./netutil');
const {AdminStore} = require('./admin/store');
const {RuntimeManager} = require('./admin/runtime');

async function start(cfg) {
  logger.init(cfg);
  logger.info('server', 'Starting %s', [cfg.pool && cfg.pool.name || 'PhantomX Pool']);
  // ensure dirs
  fs.mkdirSync(path.dirname(cfg.logging.file), {recursive: true});
  fs.mkdirSync(path.dirname(cfg.database.path), {recursive: true});
  db.init(cfg);

  // initialize dynamic configuration/admin store and runtime (DB-backed settings/coins/fees/users/logs)
  try {
    const store = new AdminStore(db);
    store.ensureInitialized(cfg);
    logger.setDb(store);
    const runtime = new RuntimeManager(cfg, store);
    cfg._runtime = runtime;
    cfg._adminStore = store;
    // allow runtime-managed settings to influence some base display/config values
    const s = runtime.getSettings();
    if (s.website_name) cfg.pool = cfg.pool || {}, cfg.pool.name = s.website_name;
    if (s.global_pool_fee != null) cfg.rewards = cfg.rewards || {}, cfg.rewards.pool_fee = runtime.getGlobalFee();
    if (s.minimum_payout != null) cfg.rewards = cfg.rewards || {}, cfg.rewards.minimum_payout = Number(s.minimum_payout);
    const primaryCoin = runtime.getActiveCoin ? runtime.getActiveCoin() : (runtime.getEnabledCoins()[0] || runtime.getCoins()[0]);
    if (primaryCoin && db.setPrimaryCoin) db.setPrimaryCoin({id: primaryCoin.id, symbol: primaryCoin.symbol});
    logger.info('server', 'Dynamic configuration store initialized (coins=%d, admins=%d)', [runtime.getCoins().length, store.listAdminUsers().length]);
  } catch (e) {
    logger.warn('server', 'Dynamic config/admin store init warning: %s', [e.message]);
  }

  const stratum = new StratumServer(cfg);
  cfg._stratum = stratum;
  state.stratum = {ok: false, host: cfg.stratum.host, port: cfg.stratum.port};
  try {
    await stratum.start();
  } catch (e) {
    logger.error('server', 'Failed to start stratum: %s', [e.message]);
    // continue so dashboard/status can show error
  }

  // Web/Admin UI and all /api/* endpoints are served by the unified Next.js
  // server in web/server.js on cfg.dashboard.port (single HTTP listener).
  const shutdown = (sig) => {
    logger.info('server', 'Shutting down (%s)', [sig || 'signal']);
    try { stratum.stop(); } catch (_) {}
    try { db.close(); } catch (_) {}
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  logger.info('server', 'Pool runtime started. Stratum: %s:%d. Web/Admin: port %d (web/server.js)', [cfg.stratum.host, cfg.stratum.port, cfg.dashboard.port]);
  try {
    const urls = netutil.getDashboardAccessUrls(cfg);
    if (urls.length) logger.info('server', 'Dashboard URL: %s', [urls.join(', ')]);
    if (String((cfg.dashboard && cfg.dashboard.host) || '0.0.0.0') === '0.0.0.0') {
      logger.info('server', 'Public endpoint: %s (host %s). Use it or the LAN IP from another machine, not 127.0.0.1. Make sure the firewall allows port %d.', [netutil.getStratumEndpointHint(cfg), (cfg.pool && cfg.pool.public_host) || 'not set', cfg.dashboard && cfg.dashboard.port || 3000]);
    }
    logger.info('server', 'Stratum endpoint (suggested for miners): %s', [netutil.getStratumEndpointHint(cfg)]);
  } catch (_) {}
  return {stratum, shutdown};
}

module.exports = {start};
