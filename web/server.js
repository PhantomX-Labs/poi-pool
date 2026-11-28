'use strict';

// Unified entrypoint: one HTTP listener on port 3000 for the Next.js web app,
// the Admin Panel UI, and every backend /api/* endpoint (including admin auth,
// CSRF, SSE, coins, fees, users, logs and monitoring).
//
// The pool engine (Stratum + SQLite/admin store) is started in this same
// process. There is intentionally no second dashboard/web server on any port.

const fs = require('fs');
const http = require('http');
const path = require('path');

const WEB_DIR = __dirname;
const ROOT_DIR = path.resolve(WEB_DIR, '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function serveStaticFile(res, filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error('Not a file');
    const ext = path.extname(filePath).toLowerCase();
    res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.end(fs.readFileSync(filePath));
  } catch (_) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not found');
  }
}

function resolveInside(root, relativePath) {
  let rel = relativePath || 'index.html';
  try { rel = decodeURIComponent(rel); } catch (_) {}
  const fp = path.resolve(root, rel.replace(/^\/+/, '') || 'index.html');
  return fp === root || fp.startsWith(root + path.sep) ? fp : null;
}

function safeDecode(value) {
  try { return decodeURIComponent(value); } catch (_) { return value; }
}

let startedPromise = null;
let running = null;

async function start(options = {}) {
  if (running) return running;
  if (startedPromise) return startedPromise;

  startedPromise = (async () => {
    const dev = options.dev != null
      ? !!options.dev
      : (process.argv.includes('--dev') || process.env.NODE_ENV === 'development');
    process.env.NODE_ENV = process.env.NODE_ENV || (dev ? 'development' : 'production');

    const {loadConfig} = require(path.join(ROOT_DIR, 'lib', 'config.js'));
    const logger = require(path.join(ROOT_DIR, 'lib', 'logger.js'));
    const db = require(path.join(ROOT_DIR, 'lib', 'db.js'));
    const {state} = require(path.join(ROOT_DIR, 'lib', 'state.js'));
    const netutil = require(path.join(ROOT_DIR, 'lib', 'netutil.js'));
    const {AdminStore} = require(path.join(ROOT_DIR, 'lib', 'admin', 'store.js'));
    const {RuntimeManager} = require(path.join(ROOT_DIR, 'lib', 'admin', 'runtime.js'));
    const {StratumServer} = require(path.join(ROOT_DIR, 'lib', 'stratum.js'));
    const dashboard = require(path.join(ROOT_DIR, 'lib', 'dashboard.js'));

    const cfg = options.config || loadConfig(process.env.POOL_CONFIG || path.join(ROOT_DIR, 'config', 'pool.yaml'));
    const port = Number(process.env.PORT || process.env.WEB_PORT || (cfg.dashboard && cfg.dashboard.port) || 3000);
    const hostname = process.env.HOST || (cfg.dashboard && cfg.dashboard.host) || '0.0.0.0';
    // Keep URL/status helpers in sync when PORT/HOST override the YAML config.
    cfg.dashboard = {...(cfg.dashboard || {}), host: hostname, port};

    logger.init(cfg);
    fs.mkdirSync(path.dirname(cfg.logging.file), {recursive: true});
    fs.mkdirSync(path.dirname(cfg.database.path), {recursive: true});
    fs.mkdirSync(path.join(ROOT_DIR, 'data'), {recursive: true});
    db.init(cfg);

    // Same dynamic configuration/admin initialization as the pool runtime.
    const store = new AdminStore(db);
    store.ensureInitialized(cfg);
    logger.setDb(store);
    const runtime = new RuntimeManager(cfg, store);
    cfg._runtime = runtime;
    cfg._adminStore = store;

    const settings = runtime.getSettings();
    if (settings.website_name) {
      cfg.pool = cfg.pool || {};
      cfg.pool.name = settings.website_name;
    }
    if (settings.global_pool_fee != null) {
      cfg.rewards = cfg.rewards || {};
      cfg.rewards.pool_fee = runtime.getGlobalFee();
    }
    if (settings.minimum_payout != null) {
      cfg.rewards = cfg.rewards || {};
      cfg.rewards.minimum_payout = Number(settings.minimum_payout);
    }
    const primaryCoin = runtime.getActiveCoin ? runtime.getActiveCoin() : (runtime.getEnabledCoins()[0] || runtime.getCoins()[0]);
    if (primaryCoin && db.setPrimaryCoin) db.setPrimaryCoin({id: primaryCoin.id, symbol: primaryCoin.symbol});
    logger.info('server', 'Admin store initialized (coins=%d, admins=%d, driver=%s)', [
      runtime.getCoins().length,
      store.listAdminUsers().length,
      db.driver || 'unknown',
    ]);

    const stratum = new StratumServer(cfg);
    cfg._stratum = stratum;
    state.stratum = {ok: false, host: cfg.stratum.host, port: cfg.stratum.port};
    try {
      await stratum.start();
    } catch (e) {
      logger.error('server', 'Failed to start stratum: %s', [e && e.message]);
    }

    const handleBackend = dashboard.createHandler(cfg);

    const next = require('next');
    const app = next({dev, dir: WEB_DIR, hostname, port});
    await app.prepare();
    const handleNext = app.getRequestHandler();

    const publicDir = path.join(WEB_DIR, 'public');
    const adminDir = path.join(publicDir, 'admin');

    const server = http.createServer(async (req, res) => {
      let parsed;
      try {
        parsed = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      } catch (_) {
        parsed = new URL('/', 'http://localhost');
      }
      const p = parsed.pathname || '/';

      try {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
      } catch (_) {}

      // All backend APIs (public + admin auth/session/CSRF/SSE) run in-process.
      if (p.startsWith('/api/')) return handleBackend(req, res);

      // Admin Panel UI is served by the same port-3000 server.
      if (p === '/admin' || p === '/admin/') return serveStaticFile(res, path.join(adminDir, 'index.html'));
      if (p === '/admin/login' || p === '/admin/login.html') return serveStaticFile(res, path.join(adminDir, 'login.html'));
      if (p.startsWith('/admin/')) {
        const fp = resolveInside(adminDir, p.replace(/^\/admin\/?/, ''));
        return fp ? serveStaticFile(res, fp) : (() => { res.statusCode = 403; res.end('Forbidden'); })();
      }

      return handleNext(req, res);
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, hostname, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    state.dashboard = {ok: true, host: hostname, port};
    logger.info('web', 'Web + Admin Panel listening on %s:%d (dev=%s)', [hostname, port, dev]);
    try {
      const urls = netutil.getDashboardAccessUrls(cfg);
      if (urls.length) logger.info('web', 'Web URL: %s', [urls.join(', ')]);
      const stratumEndpoint = netutil.getStratumEndpointHint(cfg);
      logger.info('web', 'Stratum endpoint: %s', [stratumEndpoint]);
    } catch (_) {}

    const shutdown = (sig) => {
      logger.info('web', 'Shutting down (%s)', [sig || 'signal']);
      try { server.close(); } catch (_) {}
      try { stratum.stop(); } catch (_) {}
      try { db.close(); } catch (_) {}
      process.exit(0);
    };
    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));

    return {server, app, stratum, store, runtime, cfg, port, hostname, shutdown};
  })();

  try {
    running = await startedPromise;
    return running;
  } catch (e) {
    startedPromise = null;
    throw e;
  }
}

if (require.main === module) {
  start().catch((e) => {
    console.error(e && e.stack || e);
    process.exit(1);
  });
}

module.exports = {start};
