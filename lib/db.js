'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logger = require('./logger');

let driver = null; // 'sqlite' | 'json'

let db = null; // sqlite Database
let jsonState = null;
let jsonPath = null;
let flushTimer = null;
let primaryCoinCtx = {id: 1, symbol: 'PHX'};
let _stmts = null;

function now() { return Date.now(); }
// Public worker/miner lists hide entries whose last observation is older than
// five minutes. Accounting still keeps every share and reward; only the live
// roster disappears until the worker checks in again.
const ACTIVE_WINDOW_MS = 5 * 60 * 1000;
function isRecentlySeen(ts) { return Number(ts || 0) > now() - ACTIVE_WINDOW_MS; }
function safeJson(v, d = {}) { try { return typeof v === 'string' ? JSON.parse(v || '{}') : (v || d); } catch (_) { return d; } }
function normCoinId(v) { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : primaryCoinCtx.id; }
function normSymbol(v) { return String(v || '').toUpperCase().replace(/[^A-Z0-9_-]/g, ''); }
function normNonnegative(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function ensureColumnSqlite(table, col, defSql) {
  try {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name);
    if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${defSql}`);
  } catch (_) {}
}

function prepareStatements() {
  if (driver !== 'sqlite' || !db) return;
  _stmts = {
    insShare: db.prepare(`INSERT INTO shares(ts,coin_id,coin_symbol,address,worker,difficulty,weight,valid,stale,height,block_candidate) VALUES (?,?,?,?,?,?,?,?,?,?,?)`),
    upMiner: db.prepare(`INSERT INTO miners(coin_id,coin_symbol,address,reward_type,valid_shares,invalid_shares,stale_shares,last_seen,first_seen)
      VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(coin_id,address) DO UPDATE SET
        coin_symbol=CASE WHEN excluded.coin_symbol<>'' THEN excluded.coin_symbol ELSE coin_symbol END,
        reward_type=excluded.reward_type,
        valid_shares=valid_shares+excluded.valid_shares,
        invalid_shares=invalid_shares+excluded.invalid_shares,
        stale_shares=stale_shares+excluded.stale_shares,
        last_seen=CASE WHEN excluded.last_seen>last_seen THEN excluded.last_seen ELSE last_seen END,
        first_seen=CASE WHEN first_seen IS NULL OR first_seen=0 THEN excluded.first_seen ELSE MIN(first_seen, excluded.first_seen) END`),
    upWorker: db.prepare(`INSERT INTO workers(coin_id,coin_symbol,address,worker,valid_shares,invalid_shares,stale_shares,last_seen,first_seen,difficulty)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(coin_id,address,worker) DO UPDATE SET
        coin_symbol=CASE WHEN excluded.coin_symbol<>'' THEN excluded.coin_symbol ELSE coin_symbol END,
        valid_shares=valid_shares+excluded.valid_shares,
        invalid_shares=invalid_shares+excluded.invalid_shares,
        stale_shares=stale_shares+excluded.stale_shares,
        last_seen=CASE WHEN excluded.last_seen>last_seen THEN excluded.last_seen ELSE last_seen END,
        first_seen=CASE WHEN first_seen IS NULL OR first_seen=0 THEN excluded.first_seen ELSE MIN(first_seen, excluded.first_seen) END,
        difficulty=CASE WHEN excluded.difficulty>0 THEN excluded.difficulty ELSE difficulty END`),
    insBlock: db.prepare(`INSERT INTO blocks(ts,coin_id,coin_symbol,height,hash,pow_hash,address,worker,reward,status,confirmations) VALUES (?,?,?,?,?,?,?,?,?,?,?)`),
    insPayment: db.prepare(`INSERT INTO payments(ts,coin_id,coin_symbol,address,amount,txid,status) VALUES (?,?,?,?,?,?,?)`),
    insPoolHist: db.prepare(`INSERT INTO pool_stats_history(ts,coin_id,coin_symbol,hashrate,miners,workers,accepted,rejected,stale) VALUES (?,?,?,?,?,?,?,?,?)`),
  };
}

function migrateSqlite() {
  // add coin scoping columns to core tables
  for (const t of ['miners','workers','shares','blocks','payments','stats']) {
    ensureColumnSqlite(t, 'coin_id', 'INTEGER');
    ensureColumnSqlite(t, 'coin_symbol', "TEXT DEFAULT ''");
  }
  ensureColumnSqlite('miners', 'first_seen', 'INTEGER');
  ensureColumnSqlite('workers', 'first_seen', 'INTEGER');
  ensureColumnSqlite('poi_workers', 'capacity_bytes', 'REAL DEFAULT 0');
  ensureColumnSqlite('poi_workers', 'worker_name', "TEXT DEFAULT ''");
  ensureColumnSqlite('poi_workers', 'address', "TEXT DEFAULT ''");
  ensureColumnSqlite('poi_workers', 'source_prefix', "TEXT DEFAULT ''");
  ensureColumnSqlite('poi_workers', 'identity_pubkey_hex', "TEXT DEFAULT ''");
  for (const [col, def] of [
    ['declared_mbps', 'REAL DEFAULT 0'],
    ['measured_download_mbps', 'REAL DEFAULT 0'],
    ['measured_upload_mbps', 'REAL DEFAULT 0'],
    ['measured_rtt_ms', 'REAL DEFAULT -1'],
    ['measured_jitter_ms', 'REAL DEFAULT -1'],
    ['measured_bytes_download', 'REAL DEFAULT 0'],
    ['measured_bytes_upload', 'REAL DEFAULT 0'],
    ['measured_duration_ms', 'REAL DEFAULT 0'],
    ['measurement_ts', 'INTEGER DEFAULT 0'],
    ['measurement_status', "TEXT DEFAULT 'not_available'"],
    ['measurement_reason', "TEXT DEFAULT ''"],
  ]) ensureColumnSqlite('poi_workers', col, def);
  for (const [col, def] of [
    ['bandwidth_milli', 'INTEGER DEFAULT 0'],
    ['uptime_milli', 'INTEGER DEFAULT 0'],
    ['latency_milli', 'INTEGER DEFAULT 0'],
    ['relay_milli', 'INTEGER DEFAULT 0'],
    ['score_milli', 'INTEGER DEFAULT 0'],
  ]) ensureColumnSqlite('poi_shares', col, def);
  ensureColumnSqlite('blocks', 'immature', 'INTEGER DEFAULT 0');
  ensureColumnSqlite('blocks', 'finality_status', "TEXT DEFAULT ''");
  ensureColumnSqlite('blocks', 'bft_role', "TEXT DEFAULT ''");
  // A batch that never reached the chain is a failed attempt, not a pending
  // payment. Keep the row for audit, but never present it as an unpaid payment.
  db.exec("UPDATE payments SET status='failed' WHERE status='pending' AND (txid IS NULL OR TRIM(txid)='')");

  // extended coins table fields for new admin/public features
  for (const [col, def] of [
    ['explorer_url', "TEXT DEFAULT ''"],
    ['network_stats_api', "TEXT DEFAULT ''"],
    ['public_visibility', "TEXT DEFAULT '{}'"],
    ['sort_order', 'INTEGER DEFAULT 0'],
  ]) ensureColumnSqlite('coins', col, def);

  db.exec(`
    CREATE TABLE IF NOT EXISTS pool_stats_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER,
      coin_id INTEGER,
      coin_symbol TEXT DEFAULT '',
      hashrate REAL DEFAULT 0,
      miners INTEGER DEFAULT 0,
      workers INTEGER DEFAULT 0,
      accepted INTEGER DEFAULT 0,
      rejected INTEGER DEFAULT 0,
      stale INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS poi_workers (
      worker_id TEXT PRIMARY KEY,
      operator_id TEXT DEFAULT '',
      role TEXT DEFAULT 'poi_worker',
      auth_token_hash TEXT DEFAULT '',
      active INTEGER DEFAULT 1,
      registered_at INTEGER,
      last_seen INTEGER,
      coin_id INTEGER DEFAULT 1,
      capacity_bytes REAL DEFAULT 0,
      declared_mbps REAL DEFAULT 0,
      measured_download_mbps REAL DEFAULT 0,
      measured_upload_mbps REAL DEFAULT 0,
      measured_rtt_ms REAL DEFAULT -1,
      measured_jitter_ms REAL DEFAULT -1,
      measured_bytes_download REAL DEFAULT 0,
      measured_bytes_upload REAL DEFAULT 0,
      measured_duration_ms REAL DEFAULT 0,
      measurement_ts INTEGER DEFAULT 0,
      measurement_status TEXT DEFAULT 'not_available',
      measurement_reason TEXT DEFAULT '',
      worker_name TEXT DEFAULT '',
      address TEXT DEFAULT '',
      source_prefix TEXT DEFAULT '',
      identity_pubkey_hex TEXT DEFAULT '',
      meta_json TEXT DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS poi_shares (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER,
      coin_id INTEGER DEFAULT 1,
      worker_id TEXT,
      role TEXT,
      epoch INTEGER DEFAULT 0,
      units REAL DEFAULT 0,
      evidence_hash_hex TEXT DEFAULT '',
      bandwidth_milli INTEGER DEFAULT 0,
      uptime_milli INTEGER DEFAULT 0,
      latency_milli INTEGER DEFAULT 0,
      relay_milli INTEGER DEFAULT 0,
      score_milli INTEGER DEFAULT 0,
      accepted INTEGER DEFAULT 1,
      reject_reason TEXT DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_poi_shares_worker_epoch ON poi_shares(worker_id, epoch);
    CREATE INDEX IF NOT EXISTS idx_poi_shares_coin_epoch ON poi_shares(coin_id, epoch);
    CREATE INDEX IF NOT EXISTS idx_poi_shares_evidence ON poi_shares(evidence_hash_hex);
    CREATE INDEX IF NOT EXISTS idx_shares_coin_ts ON shares(coin_id, ts);
    CREATE INDEX IF NOT EXISTS idx_shares_coin_addr_ts ON shares(coin_id, address, ts);
    CREATE INDEX IF NOT EXISTS idx_shares_coin_worker_ts ON shares(coin_id, worker, ts);
    CREATE INDEX IF NOT EXISTS idx_shares_coin_valid_ts ON shares(coin_id, valid, ts);
    CREATE INDEX IF NOT EXISTS idx_miners_coin_last ON miners(coin_id, last_seen);
    CREATE INDEX IF NOT EXISTS idx_workers_coin_last ON workers(coin_id, last_seen);
    CREATE INDEX IF NOT EXISTS idx_workers_coin_addr ON workers(coin_id, address);
    CREATE INDEX IF NOT EXISTS idx_blocks_coin_ts ON blocks(coin_id, ts);
    CREATE INDEX IF NOT EXISTS idx_blocks_last_found ON blocks(coin_id, status, address, worker, ts);
    CREATE INDEX IF NOT EXISTS idx_shares_coin_height_ts ON shares(coin_id, height, ts);
    CREATE INDEX IF NOT EXISTS idx_payments_coin_ts ON payments(coin_id, ts);
    CREATE INDEX IF NOT EXISTS idx_payments_coin_addr ON payments(coin_id, address);
    CREATE INDEX IF NOT EXISTS idx_pool_hist_coin_ts ON pool_stats_history(coin_id, ts);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_miners_coin_addr ON miners(coin_id, address);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workers_coin_addr_worker ON workers(coin_id, address, worker);
  `);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_poi_workers_identity_pubkey
    ON poi_workers(identity_pubkey_hex) WHERE identity_pubkey_hex <> ''`);

  // resolve primary coin context from admin coins table if available
  try {
    const c = db.prepare(`SELECT id,symbol FROM coins ORDER BY enabled DESC, id ASC LIMIT 1`).get();
    if (c) primaryCoinCtx = {id: c.id || 1, symbol: normSymbol(c.symbol || 'PHX') || 'PHX'};
  } catch (_) {}

  // backfill coin columns for legacy rows
  const cid = primaryCoinCtx.id, sym = primaryCoinCtx.symbol;
  try { db.prepare(`UPDATE miners SET coin_id=? WHERE coin_id IS NULL OR coin_id=0`).run(cid); } catch (_) {}
  try { db.prepare(`UPDATE workers SET coin_id=? WHERE coin_id IS NULL OR coin_id=0`).run(cid); } catch (_) {}
  try { db.prepare(`UPDATE shares SET coin_id=? WHERE coin_id IS NULL OR coin_id=0`).run(cid); } catch (_) {}
  try { db.prepare(`UPDATE blocks SET coin_id=? WHERE coin_id IS NULL OR coin_id=0`).run(cid); } catch (_) {}
  try { db.prepare(`UPDATE payments SET coin_id=? WHERE coin_id IS NULL OR coin_id=0`).run(cid); } catch (_) {}
  try { db.prepare(`UPDATE stats SET coin_id=? WHERE coin_id IS NULL OR coin_id=0`).run(cid); } catch (_) {}
  try { db.prepare(`UPDATE miners SET coin_symbol=? WHERE coin_symbol IS NULL OR coin_symbol=''`).run(sym); } catch (_) {}
  try { db.prepare(`UPDATE workers SET coin_symbol=? WHERE coin_symbol IS NULL OR coin_symbol=''`).run(sym); } catch (_) {}
  try { db.prepare(`UPDATE shares SET coin_symbol=? WHERE coin_symbol IS NULL OR coin_symbol=''`).run(sym); } catch (_) {}
  try { db.prepare(`UPDATE blocks SET coin_symbol=? WHERE coin_symbol IS NULL OR coin_symbol=''`).run(sym); } catch (_) {}
  try { db.prepare(`UPDATE payments SET coin_symbol=? WHERE coin_symbol IS NULL OR coin_symbol=''`).run(sym); } catch (_) {}
  try { db.prepare(`UPDATE miners SET first_seen=last_seen WHERE (first_seen IS NULL OR first_seen=0) AND last_seen IS NOT NULL`).run(); } catch (_) {}
  try { db.prepare(`UPDATE workers SET first_seen=last_seen WHERE (first_seen IS NULL OR first_seen=0) AND last_seen IS NOT NULL`).run(); } catch (_) {}

  prepareStatements();
}

function initSqlite(cfg) {
  let Database;
  try {
    Database = require('better-sqlite3');
  } catch (e) {
    throw new Error('better-sqlite3 is not available. Run `npm install` (a build toolchain is required) or use the fallback database. Details: ' + e.message);
  }
  fs.mkdirSync(path.dirname(cfg.database.path), {recursive: true});
  db = new Database(cfg.database.path);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS miners (
      coin_id INTEGER DEFAULT 1,
      coin_symbol TEXT DEFAULT '',
      address TEXT,
      reward_type TEXT DEFAULT 'prop',
      valid_shares INTEGER DEFAULT 0,
      invalid_shares INTEGER DEFAULT 0,
      stale_shares INTEGER DEFAULT 0,
      pending_balance REAL DEFAULT 0,
      confirmed_balance REAL DEFAULT 0,
      paid REAL DEFAULT 0,
      last_seen INTEGER,
      first_seen INTEGER,
      PRIMARY KEY(coin_id, address)
    );
    CREATE TABLE IF NOT EXISTS workers (
      coin_id INTEGER DEFAULT 1,
      coin_symbol TEXT DEFAULT '',
      address TEXT,
      worker TEXT,
      valid_shares INTEGER DEFAULT 0,
      invalid_shares INTEGER DEFAULT 0,
      stale_shares INTEGER DEFAULT 0,
      last_seen INTEGER,
      first_seen INTEGER,
      difficulty REAL DEFAULT 0,
      PRIMARY KEY(coin_id, address, worker)
    );
    CREATE TABLE IF NOT EXISTS shares (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER,
      coin_id INTEGER DEFAULT 1,
      coin_symbol TEXT DEFAULT '',
      address TEXT,
      worker TEXT,
      difficulty REAL,
      weight REAL,
      valid INTEGER,
      stale INTEGER,
      height INTEGER,
      block_candidate INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS blocks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER,
      coin_id INTEGER DEFAULT 1,
      coin_symbol TEXT DEFAULT '',
      height INTEGER,
      hash TEXT,
      pow_hash TEXT,
      address TEXT,
      worker TEXT,
      reward REAL,
      status TEXT,
      confirmations INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER,
      coin_id INTEGER DEFAULT 1,
      coin_symbol TEXT DEFAULT '',
      address TEXT,
      amount REAL,
      txid TEXT,
      status TEXT
    );
    CREATE TABLE IF NOT EXISTS stats (
      ts INTEGER,
      coin_id INTEGER DEFAULT 1,
      coin_symbol TEXT DEFAULT '',
      hashrate REAL,
      miners INTEGER,
      workers INTEGER,
      accepted INTEGER,
      rejected INTEGER,
      stale INTEGER,
      PRIMARY KEY(coin_id, ts)
    );
    CREATE TABLE IF NOT EXISTS pool_stats_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER,
      coin_id INTEGER,
      coin_symbol TEXT DEFAULT '',
      hashrate REAL DEFAULT 0,
      miners INTEGER DEFAULT 0,
      workers INTEGER DEFAULT 0,
      accepted INTEGER DEFAULT 0,
      rejected INTEGER DEFAULT 0,
      stale INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_shares_ts ON shares(ts);
    CREATE INDEX IF NOT EXISTS idx_shares_addr ON shares(address);
    CREATE INDEX IF NOT EXISTS idx_blocks_height ON blocks(height);
    -- Coin-scoped indexes are created in migrateSqlite(), AFTER legacy tables
    -- have been upgraded with coin_id/coin_symbol columns.

    -- Admin / dynamic configuration tables
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS coins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      symbol TEXT NOT NULL,
      logo TEXT DEFAULT '',
      algorithm TEXT DEFAULT '',
      enabled INTEGER DEFAULT 1,
      pool_address TEXT DEFAULT '',
      pool_port INTEGER DEFAULT 0,
      stratum_host TEXT DEFAULT '0.0.0.0',
      min_payout REAL DEFAULT 0,
      fee_percent REAL DEFAULT 0,
      fee_enabled INTEGER DEFAULT 1,
      pool_script_hex TEXT DEFAULT '',
      coin_config TEXT DEFAULT '{}',
      wallet_config TEXT DEFAULT '{}',
      daemon_config TEXT DEFAULT '{}',
      stratum_config TEXT DEFAULT '{}',
      explorer_url TEXT DEFAULT '',
      network_stats_api TEXT DEFAULT '',
      public_visibility TEXT DEFAULT '{}',
      sort_order INTEGER DEFAULT 0,
      created_at INTEGER,
      updated_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS fee_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER,
      scope TEXT,
      coin_id INTEGER,
      coin_symbol TEXT,
      old_fee REAL,
      new_fee REAL,
      changed_by TEXT,
      active INTEGER DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS admin_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'viewer',
      created_at INTEGER,
      updated_at INTEGER,
      last_login INTEGER
    );
    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER,
      username TEXT,
      role TEXT,
      csrf_token TEXT,
      ip TEXT,
      user_agent TEXT,
      created_at INTEGER,
      expires_at INTEGER,
      last_seen INTEGER
    );
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER,
      user_id INTEGER,
      username TEXT,
      category TEXT,
      action TEXT,
      details TEXT,
      ip TEXT
    );
    CREATE TABLE IF NOT EXISTS auth_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER,
      username TEXT,
      success INTEGER,
      ip TEXT,
      reason TEXT
    );
    CREATE TABLE IF NOT EXISTS app_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER,
      level TEXT,
      category TEXT,
      message TEXT,
      meta TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_logs(ts);
    CREATE INDEX IF NOT EXISTS idx_auth_ts ON auth_logs(ts);
    CREATE INDEX IF NOT EXISTS idx_app_logs_ts ON app_logs(ts);
    CREATE INDEX IF NOT EXISTS idx_app_logs_cat ON app_logs(category);
    CREATE INDEX IF NOT EXISTS idx_sessions_exp ON admin_sessions(expires_at);
  `);
  driver = 'sqlite';
  migrateSqlite();
}

function initJson(cfg) {
  const resolvedPath = cfg.database.path.replace(/\.db$/i, '') + '.json';
  // A re-init against a different store must not inherit the previous JSON
  // state. Without this, a SQLite->JSON fallback followed by an explicit JSON
  // init reuses stale shares and reports false duplicate-share errors.
  if (jsonPath !== resolvedPath) jsonState = null;
  jsonPath = resolvedPath;
  fs.mkdirSync(path.dirname(jsonPath), {recursive: true});
  if (fs.existsSync(jsonPath)) {
    try { jsonState = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); } catch (_) { jsonState = null; }
  }
  if (!jsonState) {
    jsonState = {meta: {}, miners: {}, workers: {}, shares: [], blocks: [], payments: [], stats: [], pool_stats_history: []};
  }
  jsonState.meta = jsonState.meta || {};
  jsonState.miners = jsonState.miners || {};
  jsonState.workers = jsonState.workers || {};
  jsonState.shares = jsonState.shares || [];
  jsonState.blocks = jsonState.blocks || [];
  jsonState.payments = jsonState.payments || [];
  jsonState.stats = jsonState.stats || [];
  jsonState.pool_stats_history = jsonState.pool_stats_history || [];
  jsonState.settings = jsonState.settings || {};
  jsonState.coins = jsonState.coins || [];
  jsonState.fee_history = jsonState.fee_history || [];
  jsonState.admin_users = jsonState.admin_users || [];
  jsonState.admin_sessions = jsonState.admin_sessions || [];
  jsonState.audit_logs = jsonState.audit_logs || [];
  jsonState.auth_logs = jsonState.auth_logs || [];
  jsonState.app_logs = jsonState.app_logs || [];
  jsonState._seq = jsonState._seq || {coins:1,fee_history:1,admin_users:1,audit_logs:1,auth_logs:1,app_logs:1,shares:1,blocks:1,payments:1,stats:1};
  const firstCoin = jsonState.coins[0];
  if (firstCoin) primaryCoinCtx = {id: firstCoin.id || 1, symbol: normSymbol(firstCoin.symbol || 'PHX') || 'PHX'};
  // legacy json migration
  const migArr = (arr) => arr.forEach(r => { if (!r.coin_id) r.coin_id = primaryCoinCtx.id; if (!r.coin_symbol) r.coin_symbol = primaryCoinCtx.symbol; });
  migArr(jsonState.shares); migArr(jsonState.blocks); migArr(jsonState.payments); migArr(jsonState.stats); migArr(jsonState.pool_stats_history);
  for (const p of jsonState.payments) {
    if (String(p.status || '').toLowerCase() === 'pending' && !p.txid) p.status = 'failed';
  }
  for (const k of Object.keys(jsonState.miners)) { const m = jsonState.miners[k]; if (!m.coin_id) m.coin_id = primaryCoinCtx.id; if (!m.coin_symbol) m.coin_symbol = primaryCoinCtx.symbol; if (!m.first_seen) m.first_seen = m.last_seen || 0; }
  for (const k of Object.keys(jsonState.workers)) { const w = jsonState.workers[k]; if (!w.coin_id) w.coin_id = primaryCoinCtx.id; if (!w.coin_symbol) w.coin_symbol = primaryCoinCtx.symbol; if (!w.first_seen) w.first_seen = w.last_seen || 0; }
  driver = 'json';
  flushTimer = setInterval(flushJson, 5000);
}

function flushJson() {
  if (driver !== 'json' || !jsonPath) return;
  try {
    if (jsonState.shares.length > 200000) jsonState.shares = jsonState.shares.slice(-100000);
    if (jsonState.pool_stats_history.length > 50000) jsonState.pool_stats_history = jsonState.pool_stats_history.slice(-30000);
    if (jsonState.audit_logs.length > 50000) jsonState.audit_logs = jsonState.audit_logs.slice(-30000);
    if (jsonState.auth_logs.length > 20000) jsonState.auth_logs = jsonState.auth_logs.slice(-10000);
    if (jsonState.app_logs.length > 100000) jsonState.app_logs = jsonState.app_logs.slice(-50000);
    fs.writeFileSync(jsonPath, JSON.stringify(jsonState));
  } catch (e) {
    logger.error('db', 'flush json failed: %s', [e.message]);
  }
}

function init(cfg) {
  const type = (cfg.database && cfg.database.type) || 'sqlite';
  if (type === 'sqlite') {
    try {
      initSqlite(cfg);
      logger.info('db', 'SQLite database ready: %s', [cfg.database.path]);
      return;
    } catch (e) {
      logger.warn('db', 'SQLite init failed, falling back to JSON store: %s', [e.message]);
      initJson(cfg);
      logger.info('db', 'JSON database fallback ready: %s', [jsonPath]);
      return;
    }
  }
  initJson(cfg);
  logger.info('db', 'JSON database ready: %s', [jsonPath]);
}

function close() {
  if (flushTimer) clearInterval(flushTimer);
  flushJson();
  if (db) try { db.close(); } catch (_) {}
}

function setPrimaryCoin(ctx) {
  if (!ctx) return;
  primaryCoinCtx = {id: normCoinId(ctx.id || ctx.coinId), symbol: normSymbol(ctx.symbol || ctx.coinSymbol) || primaryCoinCtx.symbol};
}

function coinCtx(s) {
  const coinId = normCoinId(s && (s.coinId != null ? s.coinId : s.coin_id));
  const coinSymbol = normSymbol((s && (s.coinSymbol || s.coin_symbol || s.symbol)) || (coinId === primaryCoinCtx.id ? primaryCoinCtx.symbol : ''));
  return {coinId, coinSymbol};
}

function getPrimaryCoin() {
  return {id: primaryCoinCtx.id, symbol: primaryCoinCtx.symbol};
}

function jsonMinerKey(coinId, address) { return `${coinId}\u0001${address}`; }
function jsonWorkerKey(coinId, address, worker) { return `${coinId}\u0001${address}\u0001${worker || ''}`; }

function recordShare(s) {
  const ts = s.ts || now();
  const worker = s.worker || '';
  const {coinId, coinSymbol} = coinCtx(s);
  if (driver === 'sqlite') {
    try {
      if (!_stmts) prepareStatements();
      _stmts.insShare.run(ts, coinId, coinSymbol, s.address, worker, s.difficulty || 0, s.weight || 0, s.valid ? 1 : 0, s.stale ? 1 : 0, s.height || 0, s.blockCandidate ? 1 : 0);
      _stmts.upMiner.run(coinId, coinSymbol, s.address, s.rewardType || 'prop', s.valid ? 1 : 0, (!s.valid && !s.stale) ? 1 : 0, s.stale ? 1 : 0, ts, ts);
      _stmts.upWorker.run(coinId, coinSymbol, s.address, worker, s.valid ? 1 : 0, (!s.valid && !s.stale) ? 1 : 0, s.stale ? 1 : 0, ts, ts, s.difficulty || 0);
    } catch (e) {
      logger.error('db', 'recordShare failed: %s', [e.message]);
    }
    return;
  }
  jsonState.shares.push({ts, coin_id: coinId, coin_symbol: coinSymbol, address: s.address, worker, difficulty: s.difficulty || 0, weight: s.weight || 0, valid: !!s.valid, stale: !!s.stale, height: s.height || 0, block_candidate: !!s.blockCandidate, rewardType: s.rewardType || 'prop'});
  const mk = jsonMinerKey(coinId, s.address);
  const m = jsonState.miners[mk] || (jsonState.miners[mk] = {coin_id: coinId, coin_symbol: coinSymbol, address: s.address, reward_type: s.rewardType || 'prop', valid_shares: 0, invalid_shares: 0, stale_shares: 0, pending_balance: 0, confirmed_balance: 0, paid: 0, last_seen: 0, first_seen: ts});
  if (s.valid) m.valid_shares++; else if (s.stale) m.stale_shares++; else m.invalid_shares++;
  m.last_seen = ts; m.reward_type = s.rewardType || m.reward_type; m.coin_symbol = coinSymbol || m.coin_symbol; if (!m.first_seen) m.first_seen = ts;
  const wk = jsonWorkerKey(coinId, s.address, worker);
  const w = jsonState.workers[wk] || (jsonState.workers[wk] = {coin_id: coinId, coin_symbol: coinSymbol, address: s.address, worker, valid_shares: 0, invalid_shares: 0, stale_shares: 0, last_seen: 0, first_seen: ts, difficulty: 0});
  if (s.valid) w.valid_shares++; else if (s.stale) w.stale_shares++; else w.invalid_shares++;
  w.last_seen = ts; w.difficulty = s.difficulty || w.difficulty; w.coin_symbol = coinSymbol || w.coin_symbol; if (!w.first_seen) w.first_seen = ts;
}

function recordBlock(b) {
  const ts = b.ts || now();
  const {coinId, coinSymbol} = coinCtx(b);
  const worker = b.worker || '';
  if (driver === 'sqlite') {
    if (!_stmts) prepareStatements();
    _stmts.insBlock.run(ts, coinId, coinSymbol, b.height || 0, b.hash || null, b.powHash || null, b.address || null, worker, b.reward || 0, b.status || 'found', b.confirmations || 0);
    return;
  }
  const row = {ts, coin_id: coinId, coin_symbol: coinSymbol, ...b, worker};
  row.reward = Number(row.reward) || 0;
  row.confirmations = Number(row.confirmations) || 0;
  jsonState.blocks.push(row);
}

// Pool-authorized PhantomX blocks are finalized by verifier/BFT attestations,
// not by Stratum submitblock. Record them idempotently so the public Blocks
// page shows real chain blocks without inventing PoW data.
function getAcceptedBlockAtHeight(coinId, height) {
  const cid = normCoinId(coinId);
  const h = Number(height) || 0;
  if (h < 1) return null;
  if (driver === 'sqlite') {
    return db.prepare(`SELECT * FROM blocks WHERE coin_id=? AND height=? AND status IN ('accepted','immature') ORDER BY id DESC LIMIT 1`).get(cid, h) || null;
  }
  return (jsonState.blocks || []).find(b => b.coin_id == cid && Number(b.height) === h && (b.status === 'accepted' || b.status === 'immature')) || null;
}

function hasAcceptedBlockAtHeight(coinId, height) {
  const cid = normCoinId(coinId);
  const h = Number(height) || 0;
  if (h < 1) return false;
  if (driver === 'sqlite') {
    const row = db.prepare(`SELECT 1 FROM blocks WHERE coin_id=? AND height=? AND status IN ('accepted','immature') LIMIT 1`).get(cid, h);
    return !!row;
  }
  return (jsonState.blocks || []).some(b => b.coin_id == cid && Number(b.height) === h && (b.status === 'accepted' || b.status === 'immature'));
}

function getMaxAcceptedBlockHeight(coinId) {
  const cid = normCoinId(coinId);
  if (driver === 'sqlite') {
    const row = db.prepare(`SELECT MAX(height) AS h FROM blocks WHERE coin_id=? AND status IN ('accepted','immature')`).get(cid);
    return row && row.h ? Number(row.h) : 0;
  }
  const rows = (jsonState.blocks || []).filter(b => b.coin_id == cid && (b.status === 'accepted' || b.status === 'immature'));
  return rows.reduce((m, b) => Math.max(m, Number(b.height) || 0), 0);
}

function recordPoiBlock(b) {
  const ts = b.ts || now();
  const {coinId, coinSymbol} = coinCtx(b);
  const hash = String(b.hash || '').trim().toLowerCase();
  const height = Number(b.height) || 0;
  if (!hash || height < 1) return {ok: false, error: 'hash and height are required'};
  const status = String(b.status || 'accepted');
  const reward = b.reward == null ? null : (Number(b.reward) || 0);
  const finalityStatus = String(b.finality_status || 'finalized');
  const bftRole = String(b.bft_role || 'finalization_only');
  if (driver === 'sqlite') {
    if (!_stmts) prepareStatements();
    const existing = db.prepare(`SELECT id, ts FROM blocks WHERE coin_id=? AND hash=? ORDER BY id DESC LIMIT 1`).get(coinId, hash);
    if (existing) {
      db.prepare(`UPDATE blocks SET status=?, reward=?, address=?, finality_status=?, bft_role=? WHERE id=?`)
        .run(status, reward, b.address || null, finalityStatus, bftRole, existing.id);
      return {ok: true, inserted: false, id: existing.id, ts: Number(existing.ts) || ts};
    }
    _stmts.insBlock.run(ts, coinId, coinSymbol, height, hash, null, b.address || null, b.worker || '', reward, status, b.confirmations || 0);
    const id = db.prepare(`SELECT last_insert_rowid() id`).get().id;
    db.prepare(`UPDATE blocks SET finality_status=?, bft_role=? WHERE id=?`).run(finalityStatus, bftRole, id);
    return {ok: true, inserted: true, id, ts};
  }
  jsonState.blocks = jsonState.blocks || [];
  const existing = jsonState.blocks.find(x => x.coin_id == coinId && String(x.hash || '').toLowerCase() === hash);
  if (existing) {
    Object.assign(existing, {status, reward, address: b.address || null, finality_status: finalityStatus, bft_role: bftRole});
    return {ok: true, inserted: false, ts: Number(existing.ts) || ts};
  }
  jsonState.blocks.push({
    ts, coin_id: coinId, coin_symbol: coinSymbol, height, hash,
    pow_hash: null, address: b.address || null, worker: b.worker || '',
    reward, status, confirmations: b.confirmations || 0,
    finality_status: finalityStatus, bft_role: bftRole,
  });
  return {ok: true, inserted: true, ts};
}

// Filled in after submitblock once the node can describe the accepted block.
function updateBlockChainData(coinId, hash, reward, confirmations) {
  if (!hash || reward == null) return;
  const cid = normCoinId(coinId);
  if (driver === 'sqlite') {
    try {
      db.prepare(`UPDATE blocks SET reward=?, confirmations=? WHERE coin_id=? AND hash=?`)
        .run(Number(reward) || 0, Number(confirmations) || 0, cid, hash);
    } catch (_) {}
    return;
  }
  const b = jsonState.blocks.find(x => x.coin_id == cid && x.hash === hash);
  if (b) {
    b.reward = Number(reward) || 0;
    b.confirmations = Number(confirmations) || 0;
  }
}

// Older rows were written before the node's real hash function was known.
// Replace them with the canonical hash from getblockhash(height).
function updateBlockHash(coinId, height, hash) {
  if (!hash || !height) return;
  const cid = normCoinId(coinId);
  if (driver === 'sqlite') {
    try {
      db.prepare(`UPDATE blocks SET hash=? WHERE coin_id=? AND height=? AND status='accepted'`)
        .run(hash, cid, height);
    } catch (_) {}
    return;
  }
  jsonState.blocks.forEach(b => {
    if (b.coin_id == cid && b.height === height && b.status === 'accepted') b.hash = hash;
  });
}

// Count of accepted pool blocks found by a wallet (or a specific worker).
function acceptedBlockCount(coinId, address, worker) {
  if (!address) return 0;
  const cid = normCoinId(coinId);
  const w = worker == null ? '' : String(worker);
  if (driver === 'sqlite') {
    const row = w
      ? db.prepare(`SELECT COUNT(*) n FROM blocks WHERE coin_id=? AND status='accepted' AND address=? AND worker=?`).get(cid, address, w)
      : db.prepare(`SELECT COUNT(*) n FROM blocks WHERE coin_id=? AND status='accepted' AND address=?`).get(cid, address);
    return row ? Number(row.n) || 0 : 0;
  }
  return jsonState.blocks.filter(b =>
    b.coin_id == cid && b.status === 'accepted' && b.address === address && (!w || (b.worker || '') === w)
  ).length;
}

// Most recent accepted pool block found by a wallet (or a specific worker).
function lastAcceptedBlockTs(coinId, address, worker) {
  if (!address) return null;
  const cid = normCoinId(coinId);
  const w = worker == null ? '' : String(worker);
  if (driver === 'sqlite') {
    const row = w
      ? db.prepare(`SELECT MAX(ts) ts FROM blocks WHERE coin_id=? AND status='accepted' AND address=? AND worker=?`).get(cid, address, w)
      : db.prepare(`SELECT MAX(ts) ts FROM blocks WHERE coin_id=? AND status='accepted' AND address=?`).get(cid, address);
    return row && row.ts ? Number(row.ts) : null;
  }
  const matches = jsonState.blocks.filter(b =>
    b.coin_id == cid && b.status === 'accepted' && b.address === address && (!w || (b.worker || '') === w)
  );
  return matches.length ? Math.max(...matches.map(b => Number(b.ts) || 0)) : null;
}

function recordPayment(p) {
  const ts = p.ts || now();
  const {coinId, coinSymbol} = coinCtx(p);
  if (driver === 'sqlite') {
    if (!_stmts) prepareStatements();
    _stmts.insPayment.run(ts, coinId, coinSymbol, p.address || null, p.amount || 0, p.txid || null, p.status || 'pending');
    return;
  }
  jsonState.payments.push({ts, coin_id: coinId, coin_symbol: coinSymbol, ...p});
}

function getOverview(coinId) {
  const cid = coinId != null ? normCoinId(coinId) : null;
  const activeCut = now() - ACTIVE_WINDOW_MS;
  const dayCut = now() - 24 * 3600 * 1000;
  if (driver === 'sqlite') {
    const wCoin = cid ? ' AND coin_id=?' : '';
    const argsA = cid ? [activeCut, cid] : [activeCut];
    const argsD = cid ? [dayCut, cid] : [dayCut];
    // active workers = workers seen recently; active miners = addresses with at least one active worker (offline workers do not count)
    const workers = db.prepare(`SELECT COUNT(*) c FROM workers WHERE last_seen > ?${wCoin}`).get(...argsA).c;
    const miners = db.prepare(`SELECT COUNT(DISTINCT address) c FROM workers WHERE last_seen > ?${wCoin}`).get(...argsA).c;
    const sh = db.prepare(`SELECT 
      COALESCE(SUM(CASE WHEN valid=1 THEN 1 ELSE 0 END),0) accepted,
      COALESCE(SUM(CASE WHEN valid=0 AND stale=0 THEN 1 ELSE 0 END),0) rejected,
      COALESCE(SUM(CASE WHEN stale=1 THEN 1 ELSE 0 END),0) stale
      FROM shares WHERE ts > ?${wCoin}`).get(...argsD);
    // Only blocks that the node actually accepted count as "found by this
    // pool". Rejected candidates (bad-cb-*, inconclusive, submit errors) are
    // kept for diagnostics but must not inflate the counter. Blocks discovered
    // by other pools never enter this table, so they cannot affect it either.
    const blocks = db.prepare(`SELECT COUNT(*) c FROM blocks WHERE status='accepted'${cid ? ' AND coin_id=?' : ''}`).get(...(cid ? [cid] : [])).c;
    const blocks24h = db.prepare(`SELECT COUNT(*) c FROM blocks WHERE status='accepted' AND ts>?${cid ? ' AND coin_id=?' : ''}`).get(...(cid ? [dayCut, cid] : [dayCut])).c;
    return {miners, workers, accepted: sh.accepted || 0, rejected: sh.rejected || 0, stale: sh.stale || 0, blocksFound: blocks, blocks_found_24h: blocks24h};
  }
  const workersArr = Object.values(jsonState.workers).filter(w => (!cid || w.coin_id == cid) && w.last_seen > activeCut);
  const workers = workersArr.length;
  const miners = new Set(workersArr.map(w => w.address)).size;
  let accepted = 0, rejected = 0, stale = 0;
  for (const s of jsonState.shares) {
    if (cid && s.coin_id != cid) continue;
    if (s.ts < dayCut) continue;
    if (s.valid) accepted++; else if (s.stale) stale++; else rejected++;
  }
  const blocksFound = jsonState.blocks.filter(b => (!cid || b.coin_id == cid) && b.status == 'accepted').length;
  const blocksFound24h = jsonState.blocks.filter(b => (!cid || b.coin_id == cid) && b.status == 'accepted' && b.ts > dayCut).length;
  return {miners, workers, accepted, rejected, stale, blocksFound, blocks_found_24h: blocksFound24h};
}

function getMiners(limit = 100, coinId) {
  limit = Math.min(Math.max(Number(limit) || 100, 1), 1000);
  const cid = coinId != null ? normCoinId(coinId) : null;
  const activeCut = now() - ACTIVE_WINDOW_MS;
  if (driver === 'sqlite') {
    if (cid) return db.prepare(`SELECT * FROM miners WHERE coin_id=? AND last_seen>? ORDER BY last_seen DESC LIMIT ?`).all(cid, activeCut, limit);
    return db.prepare(`SELECT * FROM miners WHERE last_seen>? ORDER BY last_seen DESC LIMIT ?`).all(activeCut, limit);
  }
  return Object.values(jsonState.miners).filter(m => (!cid || m.coin_id == cid) && isRecentlySeen(m.last_seen)).sort((a,b)=>b.last_seen-a.last_seen).slice(0, limit);
}

function getWorkers(limit = 200, coinId) {
  limit = Math.min(Math.max(Number(limit) || 200, 1), 2000);
  const cid = coinId != null ? normCoinId(coinId) : null;
  const activeCut = now() - ACTIVE_WINDOW_MS;
  if (driver === 'sqlite') {
    if (cid) return db.prepare(`SELECT * FROM workers WHERE coin_id=? AND last_seen>? ORDER BY last_seen DESC LIMIT ?`).all(cid, activeCut, limit);
    return db.prepare(`SELECT * FROM workers WHERE last_seen>? ORDER BY last_seen DESC LIMIT ?`).all(activeCut, limit);
  }
  return Object.values(jsonState.workers).filter(w => (!cid || w.coin_id == cid) && isRecentlySeen(w.last_seen)).sort((a,b)=>b.last_seen-a.last_seen).slice(0, limit);
}

function getBlocks(limit = 100, coinId) {
  limit = Math.min(Math.max(Number(limit) || 100, 1), 1000);
  const cid = coinId != null ? normCoinId(coinId) : null;
  // Height is authoritative: a new block must appear above older ones even if
  // it was recorded a moment later than a previous row.
  if (driver === 'sqlite') {
    if (cid) return db.prepare(`SELECT * FROM blocks WHERE coin_id=? ORDER BY height DESC, ts DESC LIMIT ?`).all(cid, limit);
    return db.prepare(`SELECT * FROM blocks ORDER BY height DESC, ts DESC LIMIT ?`).all(limit);
  }
  return jsonState.blocks.filter(b => !cid || b.coin_id == cid)
    .sort((a,b)=>(Number(b.height)||0)-(Number(a.height)||0) || (b.ts||0)-(a.ts||0)).slice(0, limit);
}

function getPayments(limit = 100, coinId) {
  limit = Math.min(Math.max(Number(limit) || 100, 1), 1000);
  const cid = coinId != null ? normCoinId(coinId) : null;
  if (driver === 'sqlite') {
    if (cid) return db.prepare(`SELECT * FROM payments WHERE coin_id=? ORDER BY ts DESC LIMIT ?`).all(cid, limit);
    return db.prepare(`SELECT * FROM payments ORDER BY ts DESC LIMIT ?`).all(limit);
  }
  return jsonState.payments.filter(p => !cid || p.coin_id == cid).sort((a,b)=>b.ts-a.ts).slice(0, limit);
}

function computeHashrate(coinId, windowSec = 600, address = null, worker = null) {
  const cid = normCoinId(coinId);
  const since = now() - Math.max(60, Number(windowSec) || 600) * 1000;
  if (driver === 'sqlite') {
    let sql = `SELECT COALESCE(SUM(COALESCE(weight, difficulty, 0)),0) w, MIN(ts) min_ts, MAX(ts) max_ts, COUNT(*) c
      FROM shares WHERE coin_id=? AND valid=1 AND stale=0 AND ts > ?`;
    const args = [cid, since];
    if (address) { sql += ` AND address=?`; args.push(address); }
    if (worker !== null && worker !== undefined) { sql += ` AND worker=?`; args.push(worker || ''); }
    const r = db.prepare(sql).get(...args);
    const span = Math.max(60, Math.min(windowSec, ((r.max_ts || now()) - (r.min_ts || since)) / 1000 || windowSec));
    const effSpan = r.c > 1 ? Math.max(60, (now() - (r.min_ts || since)) / 1000) : windowSec;
    const hashrate = effSpan > 0 ? (Number(r.w || 0) / Math.min(windowSec, effSpan)) : 0;
    return {hashrate, shareWork: Number(r.w || 0), shares: Number(r.c || 0)};
  }
  let w = 0, c = 0, minTs = null;
  for (const s of jsonState.shares) {
    if (s.coin_id != cid || !s.valid || s.stale || s.ts <= since) continue;
    if (address && s.address !== address) continue;
    if (worker !== null && worker !== undefined && (s.worker || '') !== (worker || '')) continue;
    w += Number(s.weight || s.difficulty || 0); c++; if (minTs == null || s.ts < minTs) minTs = s.ts;
  }
  const effSpan = c > 1 ? Math.max(60, Math.min(windowSec, (now() - minTs) / 1000)) : windowSec;
  return {hashrate: effSpan > 0 ? (w / Math.min(windowSec, effSpan)) : 0, shareWork: w, shares: c};
}

// Batched variants of the hot read paths above. List endpoints need these
// values for every row; calling computeHashrate()/lastAcceptedBlockTs() per row
// caused an N+1 storm (up to ~4000 queries for one miner page). One GROUP BY
// per metric keeps the cost flat as the number of miners/workers grows.
function batchHashrates(coinId, windowSec, byWorker = false, address = null) {
  const cid = normCoinId(coinId);
  const sec = Math.max(60, Number(windowSec) || 600);
  const since = now() - sec * 1000;
  const out = new Map();
  if (driver === 'sqlite') {
    const group = byWorker ? 'address, worker' : 'address';
    let sql = `SELECT address g_addr, ` + (byWorker ? 'worker g_worker, ' : '') +
      `COALESCE(SUM(COALESCE(weight, difficulty, 0)),0) w, MIN(ts) min_ts, COUNT(*) c
       FROM shares WHERE coin_id=? AND valid=1 AND stale=0 AND ts > ?`;
    const args = [cid, since];
    if (address) { sql += ' AND address=?'; args.push(address); }
    sql += ` GROUP BY ${group}`;
    for (const r of db.prepare(sql).all(...args)) {
      const effSpan = r.c > 1 ? Math.max(60, (now() - (r.min_ts || since)) / 1000) : sec;
      const hr = effSpan > 0 ? Number(r.w || 0) / Math.min(sec, effSpan) : 0;
      out.set(byWorker ? `${r.g_addr}|${r.g_worker || ''}` : String(r.g_addr), hr);
    }
    return out;
  }
  const acc = new Map();
  for (const s of jsonState.shares) {
    if (s.coin_id != cid || !s.valid || s.stale || s.ts <= since) continue;
    if (address && s.address !== address) continue;
    const key = byWorker ? `${s.address}|${s.worker || ''}` : String(s.address);
    let e = acc.get(key);
    if (!e) { e = {w: 0, c: 0, minTs: null}; acc.set(key, e); }
    e.w += Number(s.weight || s.difficulty || 0); e.c++;
    if (e.minTs == null || s.ts < e.minTs) e.minTs = s.ts;
  }
  for (const [key, e] of acc) {
    const effSpan = e.c > 1 ? Math.max(60, Math.min(sec, (now() - e.minTs) / 1000)) : sec;
    out.set(key, effSpan > 0 ? e.w / Math.min(sec, effSpan) : 0);
  }
  return out;
}

function batchWorkerCounts(coinId) {
  const cid = normCoinId(coinId);
  const activeCut = now() - ACTIVE_WINDOW_MS;
  const out = new Map();
  if (driver === 'sqlite') {
    const rows = db.prepare(`SELECT address, COUNT(*) c, COALESCE(SUM(CASE WHEN last_seen>? THEN 1 ELSE 0 END),0) o
      FROM workers WHERE coin_id=? GROUP BY address`).all(activeCut, cid);
    for (const r of rows) out.set(String(r.address), {count: r.c || 0, online: r.o || 0});
    return out;
  }
  for (const w of Object.values(jsonState.workers)) {
    if (w.coin_id != cid) continue;
    const e = out.get(String(w.address)) || {count: 0, online: 0};
    e.count++; if ((w.last_seen || 0) > activeCut) e.online++;
    out.set(String(w.address), e);
  }
  return out;
}

function batchLastBlocks(coinId) {
  const cid = normCoinId(coinId);
  const byWorker = new Map();
  const byAddress = new Map();
  const add = (address, worker, ts) => {
    const wKey = `${address || ''}|${worker || ''}`;
    const aKey = String(address || '');
    if (!byWorker.has(wKey) || (ts || 0) > byWorker.get(wKey)) byWorker.set(wKey, ts || 0);
    if (!byAddress.has(aKey) || (ts || 0) > byAddress.get(aKey)) byAddress.set(aKey, ts || 0);
  };
  if (driver === 'sqlite') {
    for (const r of db.prepare(`SELECT address, worker, MAX(ts) ts FROM blocks
      WHERE coin_id=? AND status='accepted' GROUP BY address, worker`).all(cid)) {
      add(r.address, r.worker || '', Number(r.ts) || 0);
    }
  } else {
    for (const b of jsonState.blocks) {
      if (b.coin_id != cid || b.status !== 'accepted') continue;
      add(b.address, b.worker || '', Number(b.ts) || 0);
    }
  }
  return {byWorker, byAddress};
}

// Share work recorded for completed rounds. A round is keyed by the block
// height in the miner job; only shares at or before the accepted block are
// counted so late/duplicate shares cannot inflate pool luck.
function getRoundShareStats(coinId, rounds) {
  const cid = normCoinId(coinId);
  const out = new Map();
  if (!Array.isArray(rounds) || !rounds.length) return out;
  if (driver === 'sqlite') {
    const stmt = db.prepare(`SELECT COALESCE(SUM(COALESCE(weight, difficulty, 0)),0) work, COUNT(*) shares
      FROM shares WHERE coin_id=? AND height=? AND ts<=? AND valid=1 AND stale=0`);
    for (const r of rounds) {
      const height = Number(r && r.height) || 0;
      const cutoff = Number(r && r.ts) || now();
      const row = stmt.get(cid, height, cutoff);
      out.set(height, {work: Number(row.work) || 0, shares: Number(row.shares) || 0});
    }
    return out;
  }
  for (const r of rounds) {
    const height = Number(r && r.height) || 0;
    const cutoff = Number(r && r.ts) || now();
    let work = 0, shares = 0;
    for (const s of jsonState.shares) {
      if (s.coin_id != cid || Number(s.height) !== height || !s.valid || s.stale) continue;
      if ((Number(s.ts) || 0) > cutoff) continue;
      work += Number(s.weight || s.difficulty || 0); shares++;
    }
    out.set(height, {work, shares});
  }
  return out;
}

// Aggregate the most recent valid share work used by PPLNS. Iteration stops as
// soon as the configured window is covered, so the result is bounded even on a
// busy pool.
function getPayoutWindowStats(coinId, targetWork, maxRows = 20000) {
  const cid = normCoinId(coinId);
  const target = Math.max(0, Number(targetWork) || 0);
  const limit = Math.min(Math.max(Number(maxRows) || 20000, 1), 100000);
  let rows;
  if (driver === 'sqlite') {
    rows = db.prepare(`SELECT address, ts, COALESCE(weight, difficulty, 0) work
      FROM shares WHERE coin_id=? AND valid=1 AND stale=0 ORDER BY ts DESC LIMIT ?`).all(cid, limit);
  } else {
    rows = jsonState.shares.filter(s => s.coin_id == cid && s.valid && !s.stale)
      .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0)).slice(0, limit);
  }
  const out = {work: 0, shares: 0, oldest_ts: null, newest_ts: null, by_address: {}};
  for (const r of rows) {
    const work = Number(r.work || 0);
    if (out.newest_ts == null) out.newest_ts = Number(r.ts) || null;
    out.work += work; out.shares++;
    out.oldest_ts = Number(r.ts) || out.oldest_ts;
    const key = String(r.address || '');
    out.by_address[key] = (out.by_address[key] || 0) + work;
    if (target > 0 && out.work >= target) break;
  }
  return out;
}

// PoI wallets are reward addresses attached to poi_workers, not legacy PoW
// miner rows. Resolve them from real worker/share/payment records so the
// wallet-driven Miner (PoI) panel works for internet contributions too.
function getPoiWalletStats(coinId, address) {
  const cid = normCoinId(coinId);
  if (!address) return null;
  const activeCut = now() - ACTIVE_WINDOW_MS;
  let rows;
  if (driver === 'sqlite') {
    rows = db.prepare(`SELECT * FROM poi_workers WHERE coin_id=? AND address=?`).all(cid, address);
  } else {
    rows = (jsonState.poi_workers || []).filter(w => w.coin_id == cid && w.address === address);
  }
  if (!rows.length) return null;
  const ids = rows.map(w => String(w.worker_id));
  let acceptedShares = 0, rejectedShares = 0, units = 0;
  if (driver === 'sqlite') {
    const placeholders = ids.map(() => '?').join(',');
    const totals = db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN accepted=1 THEN 1 ELSE 0 END),0) accepted,
      COALESCE(SUM(CASE WHEN accepted=0 THEN 1 ELSE 0 END),0) rejected,
      COALESCE(SUM(CASE WHEN accepted=1 THEN units ELSE 0 END),0) units
      FROM poi_shares WHERE coin_id=? AND worker_id IN (${placeholders})`).get(cid, ...ids);
    acceptedShares = totals ? Number(totals.accepted) || 0 : 0;
    rejectedShares = totals ? Number(totals.rejected) || 0 : 0;
    units = totals ? Number(totals.units) || 0 : 0;
  } else {
    const shares = (jsonState.poi_shares || []).filter(s => s.coin_id == cid && ids.includes(String(s.worker_id)));
    acceptedShares = shares.filter(s => s.accepted).length;
    rejectedShares = shares.filter(s => !s.accepted).length;
    units = shares.filter(s => s.accepted).reduce((a, s) => a + (Number(s.units) || 0), 0);
  }
  let paid = 0;
  const paidStatuses = ['paid', 'confirmed', 'sent', 'success', 'pending'];
  if (driver === 'sqlite') {
    const q = queryPayments(cid, {limit: 10000, offset: 0, address});
    for (const p of q.payments || []) {
      const st = String(p.status || '').toLowerCase();
      if (!paidStatuses.includes(st)) continue;
      // A failed batched send is recorded as pending without a txid. It is
      // not money received and must not reduce the reported unpaid balance.
      if (st === 'pending' && !p.txid) continue;
      paid += Number(p.amount) || 0;
    }
  } else {
    for (const p of jsonState.payments) {
      if (p.coin_id != cid || p.address !== address) continue;
      const st = String(p.status || '').toLowerCase();
      if (!paidStatuses.includes(st)) continue;
      if (st === 'pending' && !p.txid) continue;
      paid += Number(p.amount) || 0;
    }
  }
  const workers = rows.map(w => ({
    ...w,
    worker: w.worker_id,
    status: (w.active ? 1 : 0) && Number(w.last_seen || 0) > activeCut ? 'online' : 'offline',
  }));
  const firstSeen = workers.reduce((a, w) => Math.min(a, Number(w.registered_at || w.first_seen || 0) || 0), Infinity);
  const lastSeen = workers.reduce((a, w) => Math.max(a, Number(w.last_seen || 0) || 0), 0);
  const workersOnline = workers.filter(w => w.status === 'online').length;
  return {
    address,
    role: 'poi_worker',
    poi_mode: true,
    workers,
    workers_count: workers.length,
    workers_online: workersOnline,
    status: workersOnline > 0 ? 'online' : 'offline',
    valid_shares: acceptedShares,
    invalid_shares: rejectedShares,
    stale_shares: null, // PoI shares are accepted/rejected; stale is not applicable
    units,
    hashrate: null,
    hashrate_avg_24h: null,
    pending_balance: null, // no verified per-wallet pending balance is stored
    confirmed_balance: null,
    paid,
    first_seen: Number.isFinite(firstSeen) && firstSeen > 0 ? firstSeen : null,
    last_seen: lastSeen || null,
    last_block_found: lastAcceptedBlockTs(cid, address, ''),
    blocks_found: acceptedBlockCount(cid, address, ''),
  };
}

function getWalletStats(coinId, address) {
  const cid = normCoinId(coinId);
  if (!address) return null;
  const current = computeHashrate(cid, 600, address, null);
  const avg24h = computeHashrate(cid, 24 * 3600, address, null);
  if (driver === 'sqlite') {
    const miner = db.prepare(`SELECT * FROM miners WHERE coin_id=? AND address=?`).get(cid, address);
    if (!miner) return getPoiWalletStats(cid, address);
    const hr10 = batchHashrates(cid, 600, true, address);
    const hr24 = batchHashrates(cid, 24 * 3600, true, address);
    const lastBlocks = batchLastBlocks(cid);
    const workers = db.prepare(`SELECT * FROM workers WHERE coin_id=? AND address=? ORDER BY last_seen DESC`).all(cid, address).map(w => ({
      ...w,
      status: (w.last_seen || 0) > now() - ACTIVE_WINDOW_MS ? 'online' : 'offline',
      hashrate: hr10.get(`${address}|${w.worker || ''}`) || 0,
      hashrate_avg_24h: hr24.get(`${address}|${w.worker || ''}`) || 0,
      last_block_found: lastBlocks.byWorker.get(`${address}|${w.worker || ''}`) || null,
    }));
    const onlineWorkers = workers.filter(w => w.status === 'online').length;
    return {
      ...miner,
      workers,
      workers_count: workers.length,
      workers_online: onlineWorkers,
      status: (miner.last_seen || 0) > now() - ACTIVE_WINDOW_MS && onlineWorkers > 0 ? 'online' : 'offline',
      hashrate: current.hashrate,
      hashrate_avg_24h: avg24h.hashrate,
      last_block_found: lastAcceptedBlockTs(cid, address, ''),
      blocks_found: acceptedBlockCount(cid, address, ''),
    };
  }
  const mk = jsonMinerKey(cid, address);
  const miner = jsonState.miners[mk];
  if (!miner) return getPoiWalletStats(cid, address);
  const hr10 = batchHashrates(cid, 600, true, address);
  const hr24 = batchHashrates(cid, 24 * 3600, true, address);
  const lastBlocks = batchLastBlocks(cid);
  const workers = Object.values(jsonState.workers).filter(w => w.coin_id == cid && w.address === address).sort((a,b)=>b.last_seen-a.last_seen).map(w => ({
    ...w,
    status: (w.last_seen || 0) > now() - ACTIVE_WINDOW_MS ? 'online' : 'offline',
    hashrate: hr10.get(`${address}|${w.worker || ''}`) || 0,
    hashrate_avg_24h: hr24.get(`${address}|${w.worker || ''}`) || 0,
    last_block_found: lastBlocks.byWorker.get(`${address}|${w.worker || ''}`) || null,
  }));
  const onlineWorkers = workers.filter(w => w.status === 'online').length;
  return {
    ...miner,
    workers,
    workers_count: workers.length,
    workers_online: onlineWorkers,
    status: (miner.last_seen || 0) > now() - ACTIVE_WINDOW_MS && onlineWorkers > 0 ? 'online' : 'offline',
    hashrate: current.hashrate,
    hashrate_avg_24h: avg24h.hashrate,
    last_block_found: lastAcceptedBlockTs(cid, address, ''),
    blocks_found: acceptedBlockCount(cid, address, ''),
  };
}

function queryMiners(coinId, opts = {}) {
  const cid = normCoinId(coinId);
  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 500);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  const q = String(opts.q || '').toLowerCase().trim();
  const sort = String(opts.sort || 'hashrate');
  const activeCut = now() - ACTIVE_WINDOW_MS;
  // Compute every aggregate in one pass instead of four queries per miner.
  const workerCounts = batchWorkerCounts(cid);
  const hr10 = batchHashrates(cid, 600, false);
  const hr24 = batchHashrates(cid, 24 * 3600, false);
  const lastBlocks = batchLastBlocks(cid);
  const enrichMiner = (m) => {
    const wc = workerCounts.get(String(m.address)) || {count: 0, online: 0};
    const online = (m.last_seen || 0) > activeCut && wc.online > 0;
    return {
      ...m,
      workers_count: wc.count,
      workers_online: wc.online,
      status: online ? 'online' : 'offline',
      hashrate: hr10.get(String(m.address)) || 0,
      hashrate_avg_24h: hr24.get(String(m.address)) || 0,
      last_block_found: lastBlocks.byAddress.get(String(m.address)) || null,
    };
  };

  if (driver === 'sqlite') {
    let where = 'WHERE coin_id=?'; const args = [cid];
    if (q) { where += ' AND LOWER(address) LIKE ?'; args.push(`%${q}%`); }
    // Fast path: DB-sortable fields -> paginate in SQL, enrich only page
    if (sort === 'last_seen' || sort === 'shares' || sort === 'address') {
      const total = db.prepare(`SELECT COUNT(*) c FROM miners ${where} AND last_seen>?`).get(...args, activeCut).c;
      let order = 'ORDER BY last_seen DESC';
      if (sort === 'shares') order = 'ORDER BY valid_shares DESC, last_seen DESC';
      if (sort === 'address') order = 'ORDER BY address ASC';
      const base = db.prepare(`SELECT * FROM miners ${where} AND last_seen>? ${order} LIMIT ? OFFSET ?`).all(...args, activeCut, limit, offset);
      return {miners: base.map(enrichMiner), total, limit, offset};
    }
    // Hashrate/avg/workers sorting requires computed values; compute for candidates (recent/active miners) to bound cost
    const candidates = db.prepare(`SELECT * FROM miners ${where} AND last_seen>? ORDER BY last_seen DESC LIMIT 1000`).all(...args, activeCut);
    let rows = candidates.map(enrichMiner);
    const cmp = {
      hashrate: (a,b)=>b.hashrate-a.hashrate,
      hashrate_avg: (a,b)=>b.hashrate_avg_24h-a.hashrate_avg_24h,
      workers: (a,b)=>(b.workers_online||0)-(a.workers_online||0),
    }[sort] || ((a,b)=>b.hashrate-a.hashrate);
    rows.sort(cmp);
    const total = rows.length;
    return {miners: rows.slice(offset, offset + limit), total, limit, offset};
  }
  let rows = Object.values(jsonState.miners).filter(m => m.coin_id == cid && isRecentlySeen(m.last_seen) && (!q || String(m.address).toLowerCase().includes(q)));
  if (sort === 'last_seen' || sort === 'shares' || sort === 'address') {
    const cmpBase = sort === 'shares' ? ((a,b)=>(b.valid_shares||0)-(a.valid_shares||0)) : sort === 'address' ? ((a,b)=>String(a.address).localeCompare(String(b.address))) : ((a,b)=>(b.last_seen||0)-(a.last_seen||0));
    rows.sort(cmpBase);
    const total = rows.length;
    return {miners: rows.slice(offset, offset+limit).map(enrichMiner), total, limit, offset};
  }
  rows = rows.map(enrichMiner);
  const cmp = sort === 'hashrate_avg' ? ((a,b)=>b.hashrate_avg_24h-a.hashrate_avg_24h) : sort === 'workers' ? ((a,b)=>(b.workers_online||0)-(a.workers_online||0)) : ((a,b)=>b.hashrate-a.hashrate);
  rows.sort(cmp);
  return {miners: rows.slice(offset, offset+limit), total: rows.length, limit, offset};
}

function formatBinaryBytes(value) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB', 'ZiB'];
  let n = Number(value) || 0;
  if (n <= 0) return '0 B';
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(3)} ${units[i]}`;
}

function queryWorkers(coinId, opts = {}) {
  const cid = normCoinId(coinId);
  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 1000);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  const q = String(opts.q || '').toLowerCase().trim();
  const address = opts.address ? String(opts.address) : null;
  const sort = String(opts.sort || 'last_seen');
  const statusFilter = opts.status ? String(opts.status).toLowerCase() : '';
  const activeCut = now() - ACTIVE_WINDOW_MS;
  let rows;
  if (driver === 'sqlite') {
    let where = 'WHERE coin_id=?'; const args = [cid];
    if (address) { where += ' AND address=?'; args.push(address); }
    if (q) { where += ' AND (LOWER(address) LIKE ? OR LOWER(worker) LIKE ?)'; args.push(`%${q}%`, `%${q}%`); }
    rows = db.prepare(`SELECT * FROM workers ${where} AND last_seen>?`).all(...args, activeCut);
  } else {
    rows = Object.values(jsonState.workers).filter(w => w.coin_id == cid && isRecentlySeen(w.last_seen) && (!address || w.address === address) && (!q || String(w.address).toLowerCase().includes(q) || String(w.worker||'').toLowerCase().includes(q)));
  }
  // PoI workers are registered in poi_workers, not the legacy PoW workers
  // table. Merge them into the same public Workers page with real declared
  // capacity and accepted contribution units; hashrate stays unavailable.
  const poiList = listPoiWorkers(cid, {limit: 1000, q, offset: 0});
  const primarySymbol = getPrimaryCoin().symbol;
  const poiRows = (poiList.workers || []).map(w => {
    const wid = String(w.worker_id || '');
    const rewardAddress = String(w.address || w.operator_id || '');
    const capacity = Number(w.capacity_bytes || 0);
    return {
      coin_id: cid,
      coin_symbol: (rows[0] && rows[0].coin_symbol) || primarySymbol || '',
      worker: wid,
      worker_id: wid,
      worker_label: w.worker_name || wid,
      address: rewardAddress,
      role: w.role,
      poi_mode: true,
      active: w.active,
      registered_at: w.registered_at,
      last_seen: Number(w.last_seen || 0) || null,
      status: w.status,
      valid_shares: Number(w.shares || 0),
      invalid_shares: 0,
      stale_shares: null,
      units: Number(w.units || 0),
      capacity_bytes: capacity > 0 ? capacity : null,
      declared_capacity_bytes: capacity > 0 ? capacity : null,
      declared_capacity_display: capacity > 0 ? formatBinaryBytes(capacity) : 'Not Available',
      declared_mbps: Number(w.declared_mbps || 0) > 0 ? Number(w.declared_mbps) : null,
      hashrate: null,
      hashrate_avg_24h: null,
      last_block_found: lastAcceptedBlockTs(cid, rewardAddress, wid),
    };
  }).filter(w => !address || w.address === address);
  rows = rows.concat(poiRows);
  // One aggregate query per metric instead of three per worker.
  const hr10 = batchHashrates(cid, 600, true);
  const hr24 = batchHashrates(cid, 24 * 3600, true);
  const lastBlocks = batchLastBlocks(cid);
  rows = rows.map(w => {
    const key = `${w.address || ''}|${w.worker || ''}`;
    const online = (w.last_seen || 0) > activeCut;
    return {
      ...w,
      status: w.status || (online ? 'online':'offline'),
      hashrate: w.poi_mode ? null : (hr10.get(key) || 0),
      hashrate_avg_24h: w.poi_mode ? null : (hr24.get(key) || 0),
      last_block_found: w.poi_mode ? w.last_block_found : (lastBlocks.byWorker.get(key) || null),
    };
  });
  if (statusFilter === 'online') rows = rows.filter(w => w.status === 'online');
  if (statusFilter === 'offline') rows = rows.filter(w => w.status === 'offline');
  const cmp = {
    last_seen: (a,b)=>(b.last_seen||0)-(a.last_seen||0),
    hashrate: (a,b)=>b.hashrate-a.hashrate,
    shares: (a,b)=>(b.valid_shares||0)-(a.valid_shares||0),
    address: (a,b)=>String(a.address).localeCompare(String(b.address)),
  }[sort] || ((a,b)=>(b.last_seen||0)-(a.last_seen||0));
  rows.sort(cmp);
  const total = rows.length;
  return {workers: rows.slice(offset, offset + limit), total, limit, offset};
}

function queryBlocks(coinId, opts = {}) {
  const cid = normCoinId(coinId);
  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 500);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  if (driver === 'sqlite') {
    const total = db.prepare(`SELECT COUNT(*) c FROM blocks WHERE coin_id=?`).get(cid).c;
    const blocks = db.prepare(`SELECT * FROM blocks WHERE coin_id=? ORDER BY height DESC, ts DESC LIMIT ? OFFSET ?`).all(cid, limit, offset);
    return {blocks, total, limit, offset};
  }
  const all = jsonState.blocks.filter(b => b.coin_id == cid)
    .sort((a,b)=>(Number(b.height)||0)-(Number(a.height)||0) || (b.ts||0)-(a.ts||0));
  return {blocks: all.slice(offset, offset+limit), total: all.length, limit, offset};
}

function queryPayments(coinId, opts = {}) {
  const cid = normCoinId(coinId);
  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 500);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  const address = opts.address ? String(opts.address) : null;
  if (driver === 'sqlite') {
    let where = 'WHERE coin_id=?'; const args = [cid];
    if (address) { where += ' AND address=?'; args.push(address); }
    const total = db.prepare(`SELECT COUNT(*) c FROM payments ${where}`).get(...args).c;
    const payments = db.prepare(`SELECT * FROM payments ${where} ORDER BY ts DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
    let aggWhere = "coin_id=? AND status IN ('paid','confirmed','sent','success')";
    const aggArgs = [cid];
    if (address) { aggWhere += ' AND address=?'; aggArgs.push(address); }
    const agg = db.prepare(`SELECT COALESCE(SUM(amount),0) total_paid, MAX(ts) last_payment_ts FROM payments WHERE ${aggWhere}`).get(...aggArgs);
    return {payments, total, limit, offset, summary: agg};
  }
  let all = jsonState.payments.filter(p => p.coin_id == cid && (!address || p.address === address)).sort((a,b)=>b.ts-a.ts);
  const paid = jsonState.payments.filter(p => p.coin_id == cid && (!address || p.address === address) && ['paid','confirmed','sent','success'].includes(String(p.status||'').toLowerCase()));
  const totalPaid = paid.reduce((a,p)=>a+Number(p.amount||0),0);
  const lastTs = paid.length ? Math.max(...paid.map(p=>p.ts||0)) : null;
  return {payments: all.slice(offset, offset+limit), total: all.length, limit, offset, summary: {total_paid: totalPaid, last_payment_ts: lastTs}};
}

function getLeaderboard(coinId, opts = {}) {
  const cid = normCoinId(coinId);
  const type = String(opts.type || 'hashrate');
  const limit = Math.min(Math.max(Number(opts.limit) || 25, 1), 200);
  const r = queryMiners(cid, {limit: 1000, offset: 0, sort: type === 'shares' ? 'shares' : 'hashrate'});
  let rows = r.miners.slice();
  if (type === 'shares') rows.sort((a,b)=>(b.valid_shares||0)-(a.valid_shares||0));
  else rows.sort((a,b)=>(b.hashrate||0)-(a.hashrate||0));
  return {items: rows.slice(0, limit), type};
}

function getHashrateSeries(coinId, opts = {}) {
  const cid = normCoinId(coinId);
  const range = String(opts.range || '1h');
  const rangeSec = ({'1h':3600,'6h':21600,'24h':86400,'7d':604800,'30d':2592000})[range] || 3600;
  const bucket = rangeSec <= 21600 ? 300 : (rangeSec <= 86400 ? 900 : (rangeSec <= 604800 ? 3600 : 21600));
  const since = now() - rangeSec * 1000;
  const address = opts.address || null;
  const worker = opts.worker !== undefined ? opts.worker : null;
  if (driver === 'sqlite') {
    let sql = `SELECT CAST((ts / ?) AS INTEGER) * ? AS bucket_ts, SUM(CASE WHEN valid=1 AND stale=0 THEN COALESCE(weight,difficulty,0) ELSE 0 END) w
      FROM shares WHERE coin_id=? AND ts > ?`;
    const args = [bucket * 1000, bucket, cid, since];
    if (address) { sql += ' AND address=?'; args.push(address); }
    if (worker !== null) { sql += ' AND worker=?'; args.push(worker || ''); }
    sql += ' GROUP BY bucket_ts ORDER BY bucket_ts ASC';
    const rows = db.prepare(sql).all(...args);
    const map = new Map(rows.map(r => [Number(r.bucket_ts), Number(r.w || 0)]));
    const points = [];
    const start = Math.floor(since / (bucket * 1000)) * bucket;
    const end = Math.floor(now() / (bucket * 1000)) * bucket;
    for (let t = start; t <= end; t += bucket) {
      const w = map.get(t) || 0;
      points.push({ts: t * 1000, hashrate: w / bucket});
    }
    return {range, bucketSec: bucket, points};
  }
  const buckets = new Map();
  for (const s of jsonState.shares) {
    if (s.coin_id != cid || s.ts <= since) continue;
    if (address && s.address !== address) continue;
    if (worker !== null && (s.worker || '') !== (worker || '')) continue;
    if (!s.valid || s.stale) continue;
    const b = Math.floor(s.ts / (bucket * 1000)) * bucket;
    buckets.set(b, (buckets.get(b) || 0) + Number(s.weight || s.difficulty || 0));
  }
  const points = [];
  const start = Math.floor(since / (bucket * 1000)) * bucket;
  const end = Math.floor(now() / (bucket * 1000)) * bucket;
  for (let t = start; t <= end; t += bucket) points.push({ts: t * 1000, hashrate: (buckets.get(t) || 0) / bucket});
  return {range, bucketSec: bucket, points};
}

function recordPoolStatsSample(coinId, sample) {
  const cid = normCoinId(coinId);
  const ts = sample.ts || now();
  const row = {ts, coin_id: cid, coin_symbol: sample.coinSymbol || sample.coin_symbol || primaryCoinCtx.symbol, hashrate: Number(sample.hashrate || 0), miners: Number(sample.miners || 0), workers: Number(sample.workers || 0), accepted: Number(sample.accepted || 0), rejected: Number(sample.rejected || 0), stale: Number(sample.stale || 0)};
  if (driver === 'sqlite') {
    if (!_stmts) prepareStatements();
    try { _stmts.insPoolHist.run(row.ts, row.coin_id, row.coin_symbol, row.hashrate, row.miners, row.workers, row.accepted, row.rejected, row.stale); } catch (_) {}
    try { db.prepare(`INSERT INTO stats(ts,coin_id,coin_symbol,hashrate,miners,workers,accepted,rejected,stale) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(coin_id,ts) DO UPDATE SET hashrate=excluded.hashrate,miners=excluded.miners,workers=excluded.workers,accepted=excluded.accepted,rejected=excluded.rejected,stale=excluded.stale`).run(row.ts, row.coin_id, row.coin_symbol, row.hashrate, row.miners, row.workers, row.accepted, row.rejected, row.stale); } catch (_) {}
    return;
  }
  jsonState.pool_stats_history.push(row);
}

function getCoinDashboardStats(coinId) {
  const cid = normCoinId(coinId);
  const ov = getOverview(cid);
  const cur = computeHashrate(cid, 600, null, null);
  const avg24 = computeHashrate(cid, 24 * 3600, null, null);
  let lastBlock = null;
  if (driver === 'sqlite') lastBlock = db.prepare(`SELECT * FROM blocks WHERE coin_id=? ORDER BY ts DESC LIMIT 1`).get(cid) || null;
  else lastBlock = [...jsonState.blocks].filter(b=>b.coin_id==cid).sort((a,b)=>b.ts-a.ts)[0] || null;
  // highest hashrate approximation from recent pool history
  let highest = null;
  if (driver === 'sqlite') {
    try { const r = db.prepare(`SELECT MAX(hashrate) h FROM pool_stats_history WHERE coin_id=? AND ts>?`).get(cid, now()-30*24*3600*1000); highest = r && r.h != null ? Number(r.h) : null; } catch (_) {}
  } else {
    const vals = jsonState.pool_stats_history.filter(h=>h.coin_id==cid && h.ts>now()-30*24*3600*1000).map(h=>Number(h.hashrate||0));
    highest = vals.length ? Math.max(...vals) : null;
  }
  const shares24h = (driver === 'sqlite')
    ? db.prepare(`SELECT COALESCE(SUM(CASE WHEN valid=1 THEN 1 ELSE 0 END),0) v, COALESCE(SUM(CASE WHEN valid=0 AND stale=0 THEN 1 ELSE 0 END),0) i, COALESCE(SUM(CASE WHEN stale=1 THEN 1 ELSE 0 END),0) s FROM shares WHERE coin_id=? AND ts>?`).get(cid, now()-24*3600*1000)
    : (()=>{ let v=0,i=0,s=0; const cut=now()-24*3600*1000; for(const sh of jsonState.shares){ if(sh.coin_id!=cid||sh.ts<=cut) continue; if(sh.valid)v++; else if(sh.stale)s++; else i++; } return {v,i,s}; })();
  return {
    ...ov,
    hashrate: cur.hashrate,
    hashrate_avg_24h: avg24.hashrate,
    hashrate_highest: highest != null ? Math.max(highest, cur.hashrate) : cur.hashrate,
    valid_shares_24h: shares24h.v != null ? shares24h.v : (shares24h.valid || 0),
    invalid_shares_24h: shares24h.i != null ? shares24h.i : (shares24h.invalid || 0),
    stale_shares_24h: shares24h.s != null ? shares24h.s : (shares24h.stale || 0),
    last_block: lastBlock,
  };
}

// Binary byte units used for PoI capacity. 1 KiB = 1024 B.
const POI_CAPACITY_UNITS = {
  b: 1,
  kib: 1024, kb: 1024,
  mib: 1024 ** 2, mb: 1024 ** 2,
  gib: 1024 ** 3, gb: 1024 ** 3,
  tib: 1024 ** 4, tb: 1024 ** 4,
  pib: 1024 ** 5, pb: 1024 ** 5,
  eib: 1024 ** 6, eb: 1024 ** 6,
};

// Canonical worker ids are `pool_id/address.workername`. The wallet-declared
// name is the only free-form part, so constrain it to a small portable charset.
const POI_WORKER_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

function normalizePoiWorkerName(value) {
  const name = String(value || '').trim();
  if (name && !POI_WORKER_NAME_RE.test(name)) throw new Error('invalid worker_name');
  return name;
}

// Payout/operator addresses are self-declared. Only the format is checked:
// bech32-like phantomx1/tphx1/rphx1 addresses are accepted, and simple legacy
// fixture labels (e.g. "poi-wallet") keep working during the cutover window.
// There is deliberately no RPC validateaddress/proof-of-control requirement.
function normalizePoiAddress(value) {
  const addr = String(value || '').trim();
  if (!addr) return '';
  if (addr.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(addr)) throw new Error('invalid address');
  return addr;
}

// Accept a raw byte count, or {value, unit}, or a string like "2 TiB" / "512GiB".
function parseCapacityBytes(input) {
  if (input == null || input === '') return 0;
  if (typeof input === 'number') return Number.isFinite(input) && input > 0 ? input : 0;
  if (typeof input === 'object') {
    const v = Number(input.value != null ? input.value : input.bytes);
    const u = String(input.unit || 'B').trim().toLowerCase().replace(/[^a-z]/g, '');
    const mult = POI_CAPACITY_UNITS[u] || POI_CAPACITY_UNITS[u.replace(/b$/, '') + 'b'];
    if (!Number.isFinite(v) || v < 0 || !mult) throw new Error('invalid capacity');
    return v * mult;
  }
  const s = String(input).trim();
  const m = s.match(/^([0-9]*\.?[0-9]+)\s*([a-zA-Z]+)?$/);
  if (!m) throw new Error('invalid capacity');
  const v = Number(m[1]);
  const u = String(m[2] || 'B').toLowerCase().replace(/[^a-z]/g, '');
  const mult = POI_CAPACITY_UNITS[u] || POI_CAPACITY_UNITS[u.replace(/b$/, '') + 'b'];
  if (!Number.isFinite(v) || v < 0 || !mult) throw new Error('invalid capacity unit');
  return v * mult;
}

function registerPoiWorker({workerId, operatorId, role, authToken, coinId, meta, capacityBytes, declaredMbps, workerName, address, sourcePrefix, identityPubkeyHex}) {
  const ts = now();
  const cid = normCoinId(coinId);
  const wid = String(workerId || '').trim();
  const oid = String(operatorId || '').trim();
  const r = String(role || 'poi_worker').trim();
  const wname = normalizePoiWorkerName(workerName);
  const addr = normalizePoiAddress(address);
  if (!wid) throw new Error('worker_id required');
  if (!oid) throw new Error('operator_id required');
  if (!['poi_worker','verifier_worker','storage_provider','pool_operator','storage_client'].includes(r)) throw new Error('invalid role');
  const cap = parseCapacityBytes(capacityBytes);
  const declared = normNonnegative(declaredMbps);
  const prefix = String(sourcePrefix || '').trim();
  const identityKey = String(identityPubkeyHex || '').trim().toLowerCase();
  if (identityKey && !/^[0-9a-f]{64}$/.test(identityKey)) throw new Error('invalid identity_pubkey_hex');
  // Legacy tokens are optional and are never used for authentication. Keeping
  // a hash is only for backwards-compatible audit/storage of old clients.
  const tokenHash = authToken ? sha256Hex(authToken) : '';
  if (driver === 'sqlite') {
    const exists = db.prepare(`SELECT worker_id,operator_id,identity_pubkey_hex FROM poi_workers WHERE worker_id=?`).get(wid);
    if (exists) {
      if (exists.operator_id && exists.operator_id !== oid) throw new Error('operator_id cannot change for a registered worker');
      if (exists.identity_pubkey_hex && identityKey && exists.identity_pubkey_hex !== identityKey) {
        throw new Error('node identity cannot change for a registered worker');
      }
      // Re-register is the identity-bound settings update: keep the pool's
      // advertised capacity and meta in sync with the wallet that reconnects.
      const metaJson = JSON.stringify(meta && typeof meta === 'object' ? meta : {});
      if (identityKey) {
        const conflict = db.prepare(`SELECT worker_id FROM poi_workers WHERE identity_pubkey_hex=? AND worker_id<>?`).get(identityKey, wid);
        if (conflict) throw new Error('node identity is already bound to another worker');
      }
      db.prepare(`UPDATE poi_workers SET operator_id=CASE WHEN operator_id='' THEN ? ELSE operator_id END, capacity_bytes=?, declared_mbps=?, meta_json=?, worker_name=CASE WHEN ?<>'' THEN ? ELSE worker_name END, address=CASE WHEN ?<>'' THEN ? ELSE address END, source_prefix=CASE WHEN ?<>'' THEN ? ELSE source_prefix END, identity_pubkey_hex=CASE WHEN ?<>'' THEN ? ELSE identity_pubkey_hex END, last_seen=?, active=1 WHERE worker_id=?`)
        .run(oid, cap, declared, metaJson, wname, wname, addr, addr, prefix, prefix, identityKey, identityKey, ts, wid);
      return {worker_id: wid, operator_id: oid, role: r, coin_id: cid, capacity_bytes: cap, declared_mbps: declared, worker_name: wname, address: addr, meta: meta && typeof meta === 'object' ? meta : {}, registered_at: ts, updated: true};
    }
    if (identityKey) {
      const conflict = db.prepare(`SELECT worker_id FROM poi_workers WHERE identity_pubkey_hex=?`).get(identityKey);
      if (conflict) throw new Error('node identity is already bound to another worker');
    }
    db.prepare(`INSERT INTO poi_workers(worker_id,operator_id,role,auth_token_hash,active,registered_at,last_seen,coin_id,capacity_bytes,declared_mbps,worker_name,address,source_prefix,identity_pubkey_hex,meta_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(wid, oid, r, tokenHash, 1, ts, ts, cid, cap, declared, wname, addr, prefix, identityKey, JSON.stringify(meta && typeof meta === 'object' ? meta : {}));
    return {worker_id: wid, operator_id: oid, role: r, coin_id: cid, capacity_bytes: cap, declared_mbps: declared, worker_name: wname, address: addr, registered_at: ts};
  }
  jsonState.poi_workers = jsonState.poi_workers || [];
  const ex = jsonState.poi_workers.find(w => w.worker_id === wid);
  const metaJson = JSON.stringify(meta && typeof meta === 'object' ? meta : {});
  if (ex) {
    if (ex.operator_id && ex.operator_id !== oid) throw new Error('operator_id cannot change for a registered worker');
    if (ex.identity_pubkey_hex && identityKey && ex.identity_pubkey_hex !== identityKey) {
      throw new Error('node identity cannot change for a registered worker');
    }
    if (identityKey && (jsonState.poi_workers || []).some((w) =>
      w.worker_id !== wid && String(w.identity_pubkey_hex || '').toLowerCase() === identityKey)) {
      throw new Error('node identity is already bound to another worker');
    }
    if (!ex.operator_id) ex.operator_id = oid;
    if (wname) ex.worker_name = wname;
    if (addr) ex.address = addr;
    if (prefix) ex.source_prefix = prefix;
    ex.capacity_bytes = cap;
    ex.declared_mbps = declared;
    ex.meta_json = metaJson;
    if (identityKey) ex.identity_pubkey_hex = identityKey;
    ex.last_seen = ts;
    ex.active = 1;
    return {worker_id: wid, operator_id: oid, role: r, coin_id: cid, capacity_bytes: cap, declared_mbps: declared, worker_name: wname, address: addr, meta: meta && typeof meta === 'object' ? meta : {}, registered_at: ts, updated: true};
  }
  if (identityKey && (jsonState.poi_workers || []).some((w) =>
    String(w.identity_pubkey_hex || '').toLowerCase() === identityKey)) {
    throw new Error('node identity is already bound to another worker');
  }
  const row = {worker_id: wid, operator_id: oid, role: r, auth_token_hash: tokenHash, active: 1, registered_at: ts, last_seen: ts, coin_id: cid, capacity_bytes: cap, declared_mbps: declared, worker_name: wname, address: addr, source_prefix: prefix, identity_pubkey_hex: identityKey, meta_json: metaJson};
  jsonState.poi_workers.push(row);
  return {worker_id: wid, operator_id: oid, role: r, coin_id: cid, capacity_bytes: cap, declared_mbps: declared, worker_name: wname, address: addr, registered_at: ts};
}

function getPoiWorkerPolicyCounts(coinId, {operatorId = '', address = '', sourcePrefix = '', excludeWorkerId = ''} = {}) {
  const cid = normCoinId(coinId);
  const operator = String(operatorId || '').trim();
  const wallet = String(address || '').trim();
  const prefix = String(sourcePrefix || '').trim();
  const excluded = String(excludeWorkerId || '').trim();
  if (driver === 'sqlite') {
    const where = ['coin_id=?'];
    const args = [cid];
    if (excluded) { where.push('worker_id<>?'); args.push(excluded); }
    const counts = db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN LOWER(TRIM(operator_id))=LOWER(?) THEN 1 ELSE 0 END),0) operator_count,
      COALESCE(SUM(CASE WHEN LOWER(TRIM(address))=LOWER(?) THEN 1 ELSE 0 END),0) wallet_count,
      COALESCE(SUM(CASE WHEN source_prefix=? THEN 1 ELSE 0 END),0) endpoint_prefix_count,
      COALESCE(SUM(CASE WHEN source_prefix IS NULL OR source_prefix='' THEN 1 ELSE 0 END),0) unknown_endpoint_prefix_count
      FROM poi_workers WHERE ${where.join(' AND ')}`).get(operator, wallet, prefix, ...args);
    return {
      operator_count: Number(counts.operator_count),
      wallet_count: Number(counts.wallet_count),
      endpoint_prefix_count: Number(counts.endpoint_prefix_count),
      unknown_endpoint_prefix_count: Number(counts.unknown_endpoint_prefix_count),
    };
  }
  const workers = (jsonState.poi_workers || []).filter((worker) =>
    Number(worker.coin_id || 1) === cid && (!excluded || worker.worker_id !== excluded));
  return {
    operator_count: workers.filter((worker) => String(worker.operator_id || '').trim().toLowerCase() === operator.toLowerCase()).length,
    wallet_count: workers.filter((worker) => String(worker.address || '').trim().toLowerCase() === wallet.toLowerCase()).length,
    endpoint_prefix_count: workers.filter((worker) => String(worker.source_prefix || '').trim() === prefix).length,
    unknown_endpoint_prefix_count: workers.filter((worker) => !String(worker.source_prefix || '').trim()).length,
  };
}

// Update a worker's declared capacity. The legacy token argument is ignored;
// authentication is the active registered worker_id.
function updatePoiWorkerCapacity(workerId, authToken, capacityBytes, declaredMbps) {
  const cap = parseCapacityBytes(capacityBytes);
  const declared = normNonnegative(declaredMbps);
  const w = authenticatePoiWorker(workerId, authToken);
  if (driver === 'sqlite') {
    db.prepare('UPDATE poi_workers SET capacity_bytes=?, declared_mbps=?, last_seen=? WHERE worker_id=?').run(cap, declared, now(), w.worker_id);
  } else {
    const row = (jsonState.poi_workers || []).find(x => x.worker_id === w.worker_id);
    if (row) { row.capacity_bytes = cap; row.declared_mbps = declared; }
  }
  return {ok: true, worker_id: w.worker_id, capacity_bytes: cap, declared_mbps: declared};
}

// Total committed storage capacity across active storage providers = Pool Size.
function getPoiPoolSize(coinId) {
  const cid = normCoinId(coinId);
  if (driver === 'sqlite') {
    const r = db.prepare(`SELECT COALESCE(SUM(capacity_bytes),0) bytes, COUNT(*) providers, COALESCE(SUM(CASE WHEN active=1 THEN 1 ELSE 0 END),0) active_providers FROM poi_workers WHERE coin_id=? AND role='storage_provider'`).get(cid);
    return {ok: true, coin_id: cid, pool_size_bytes: Number(r.bytes || 0), providers: r.providers || 0, active_providers: r.active_providers || 0};
  }
  const ws = (jsonState.poi_workers || []).filter(w => w.coin_id == cid && w.role === 'storage_provider');
  return {ok: true, coin_id: cid, pool_size_bytes: ws.reduce((a,w)=>a+Number(w.capacity_bytes||0),0), providers: ws.length, active_providers: ws.filter(w=>w.active).length};
}

// Tokenless worker identity: an active registered worker is authenticated by
// its canonical worker_id alone. A legacy authToken argument is accepted for
// call-site compatibility but deliberately ignored -- never compared to the
// stored hash. Unknown and inactive workers are still rejected.
function authenticatePoiWorker(workerId, authToken) {
  const wid = String(workerId || '').trim();
  if (driver === 'sqlite') {
    const w = db.prepare(`SELECT * FROM poi_workers WHERE worker_id=?`).get(wid);
    if (!w) throw new Error('worker not found');
    if (!w.active) throw new Error('worker inactive');
    db.prepare(`UPDATE poi_workers SET last_seen=?, active=1 WHERE worker_id=?`).run(now(), wid);
    return w;
  }
  jsonState.poi_workers = jsonState.poi_workers || [];
  const w = jsonState.poi_workers.find(x => x.worker_id === wid);
  if (!w) throw new Error('worker not found');
  if (!w.active) throw new Error('worker inactive');
  w.last_seen = now();
  w.active = 1;
  return w;
}

function getPoiWorkerIdentityBinding(coinId, workerId) {
  const cid = normCoinId(coinId);
  const wid = String(workerId || '').trim();
  if (!wid) throw new Error('worker_id required');
  if (driver === 'sqlite') {
    const row = db.prepare(`SELECT identity_pubkey_hex FROM poi_workers WHERE coin_id=? AND worker_id=?`).get(cid, wid);
    return row ? {ok: true, identity_pubkey_hex: row.identity_pubkey_hex || ''} : {ok: false, error: 'worker not found'};
  }
  const row = (jsonState.poi_workers || []).find((worker) => Number(worker.coin_id || 1) === cid && worker.worker_id === wid);
  return row ? {ok: true, identity_pubkey_hex: row.identity_pubkey_hex || ''} : {ok: false, error: 'worker not found'};
}

// Going offline remains an idempotent local state change. The legacy token
// argument is ignored, and inactive workers can be marked offline again.
function setPoiWorkerOffline(workerId, authToken) {
  const wid = String(workerId || '').trim();
  const ts = now();
  if (driver === 'sqlite') {
    const w = db.prepare(`SELECT worker_id FROM poi_workers WHERE worker_id=?`).get(wid);
    if (!w) throw new Error('worker not found');
    // Mark offline by setting active=0 and last_seen to stale time so UI shows offline immediately.
    db.prepare(`UPDATE poi_workers SET active=0, last_seen=? WHERE worker_id=?`).run(ts - ACTIVE_WINDOW_MS - 60_000, wid);
    return { ok: true, worker_id: wid, status: 'offline' };
  }
  jsonState.poi_workers = jsonState.poi_workers || [];
  const w = jsonState.poi_workers.find(x => x.worker_id === wid);
  if (!w) throw new Error('worker not found');
  w.active = 0;
  w.last_seen = ts - ACTIVE_WINDOW_MS - 60_000;
  return { ok: true, worker_id: wid, status: 'offline' };
}

function normPoiMilli(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.max(0, Math.min(100000, Math.round(n)));
}

function submitPoiShare({workerId, role, epoch, units, evidenceHashHex, coinId, authToken, bandwidthMilli, uptimeMilli, latencyMilli, relayMilli, scoreMilli, components, minShareIntervalSeconds}) {
  const ts = now();
  const wid = String(workerId || '').trim();
  const r = String(role || 'poi_worker').trim();
  const e = Number(epoch);
  const u = Number(units);
  const ev = String(evidenceHashHex || '').trim().toLowerCase();
  const cid = normCoinId(coinId);
  if (!wid) throw new Error('worker_id required');
  if (!Number.isFinite(e) || e < 0) throw new Error('epoch required');
  if (!Number.isFinite(u) || u <= 0) throw new Error('units must be > 0');
  if (!ev) throw new Error('evidence_hash_hex required');
  // Evidence hash must be a real hex digest (sha256/sha256d), not an address or arbitrary string.
  if (!/^[0-9a-f]{64}$/.test(ev)) throw new Error('evidence_hash_hex must be 64 hex chars (sha256/sha256d evidence digest)');
  const bw = normPoiMilli(bandwidthMilli != null ? bandwidthMilli : (components && components.bandwidth));
  const up = normPoiMilli(uptimeMilli != null ? uptimeMilli : (components && components.uptime));
  const lat = normPoiMilli(latencyMilli != null ? latencyMilli : (components && components.latency));
  const rel = normPoiMilli(relayMilli != null ? relayMilli : (components && components.relay));
  const sc = normPoiMilli(scoreMilli != null ? scoreMilli : (components && components.score));
  // One accepted share represents one contribution interval. Without this
  // guard a client that submits on every Start can mint unlimited accounting
  // units/shares simply by toggling PoI rapidly.
  const minInterval = Math.max(0, Number(minShareIntervalSeconds) || 0);
  if (minInterval > 0) {
    const cutoff = ts - minInterval * 1000;
    let lastTs = 0;
    if (driver === 'sqlite') {
      const last = db.prepare(`SELECT ts FROM poi_shares WHERE worker_id=? AND coin_id=? AND role=? AND accepted=1 ORDER BY ts DESC LIMIT 1`).get(wid, cid, r);
      lastTs = last ? Number(last.ts) || 0 : 0;
    } else {
      for (const s of (jsonState.poi_shares || [])) {
        if (s.worker_id !== wid || s.coin_id != cid || s.role !== r || !s.accepted) continue;
        const sTs = Number(s.ts) || 0;
        if (sTs > lastTs) lastTs = sTs;
      }
    }
    if (lastTs > cutoff) throw new Error(`share too frequent: minimum ${minInterval}s between accepted ${r} shares`);
  }
  const w = authenticatePoiWorker(wid, authToken);
  if (w.role !== r) throw new Error('role mismatch');
  const row = {ts, coin_id: cid, worker_id: wid, role: r, epoch: e, units: u, evidence_hash_hex: ev, bandwidth_milli: bw, uptime_milli: up, latency_milli: lat, relay_milli: rel, score_milli: sc, accepted: 1, reject_reason: ''};
  if (driver === 'sqlite') {
    const dup = db.prepare(`SELECT id FROM poi_shares WHERE worker_id=? AND epoch=? AND role=? AND evidence_hash_hex=?`).get(wid, e, r, ev);
    if (dup) throw new Error('duplicate share');
    db.prepare(`INSERT INTO poi_shares(ts,coin_id,worker_id,role,epoch,units,evidence_hash_hex,bandwidth_milli,uptime_milli,latency_milli,relay_milli,score_milli,accepted,reject_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(ts, cid, wid, r, e, u, ev, bw, up, lat, rel, sc, 1, '');
    return {ok: true, worker_id: wid, role: r, epoch: e, units: u, evidence_hash_hex: ev, bandwidth_milli: bw, uptime_milli: up, latency_milli: lat, relay_milli: rel, score_milli: sc, ts};
  }
  jsonState.poi_shares = jsonState.poi_shares || [];
  if (jsonState.poi_shares.find(s => s.worker_id === wid && s.epoch === e && s.role === r && s.evidence_hash_hex === ev)) throw new Error('duplicate share');
  jsonState.poi_shares.push(row);
  return {ok: true, worker_id: wid, role: r, epoch: e, units: u, evidence_hash_hex: ev, bandwidth_milli: bw, uptime_milli: up, latency_milli: lat, relay_milli: rel, score_milli: sc, ts};
}

// Called when a share was persisted but certificate verification failed. The
// share must not count toward PoI rates or rewards, so it is marked rejected.
function rejectPoiShare({workerId, epoch, evidenceHashHex, reason}) {
  const wid = String(workerId || '').trim();
  const e = Number(epoch);
  const ev = String(evidenceHashHex || '').trim().toLowerCase();
  const why = String(reason || 'certificate verification failed').slice(0, 500);
  if (driver === 'sqlite') {
    const info = db.prepare(`UPDATE poi_shares SET accepted=0, reject_reason=? WHERE worker_id=? AND epoch=? AND evidence_hash_hex=? AND accepted=1`)
      .run(why, wid, e, ev);
    return {ok: info.changes > 0, worker_id: wid, epoch: e, evidence_hash_hex: ev, reject_reason: why};
  }
  let changed = 0;
  for (const share of (jsonState.poi_shares || [])) {
    if (share.worker_id === wid && Number(share.epoch) === e && share.evidence_hash_hex === ev && share.accepted) {
      share.accepted = 0;
      share.reject_reason = why;
      changed++;
    }
  }
  if (changed) flushJson();
  return {ok: changed > 0, worker_id: wid, epoch: e, evidence_hash_hex: ev, reject_reason: why};
}

// Rolling-window contribution rates for PoI. Only accepted shares count.
// Units/shares inside the window drive live rates; cumulative values are
// accounting only and must never be presented as speed.
function getPoiRateStats(coinId, windowSeconds, opts = {}) {
  const cid = normCoinId(coinId);
  const sec = Math.max(1, Number(windowSeconds) || 300);
  const shareSec = Math.max(1, Number(opts.shareRateWindowSeconds) || sec);
  const targetSec = Math.max(1, Number(opts.targetBlockIntervalSeconds) || 60);
  const unitsCut = now() - sec * 1000;
  const sharesCut = now() - shareSec * 1000;
  const acc = new Map();
  const ensure = (workerId) => {
    const key = String(workerId || '');
    let e = acc.get(key);
    if (!e) { e = {worker_id: key, window_units: 0, window_shares: 0, cumulative_units: 0, cumulative_shares: 0}; acc.set(key, e); }
    return e;
  };
  if (driver === 'sqlite') {
    const rows = db.prepare(`SELECT worker_id,
        COALESCE(SUM(CASE WHEN ts > ? THEN units ELSE 0 END),0) window_units,
        COALESCE(SUM(CASE WHEN ts > ? THEN 1 ELSE 0 END),0) window_shares,
        COALESCE(SUM(units),0) cumulative_units,
        COUNT(*) cumulative_shares
      FROM poi_shares WHERE coin_id=? AND accepted=1 GROUP BY worker_id`)
      .all(unitsCut, sharesCut, cid);
    for (const r of rows) {
      const e = ensure(r.worker_id);
      e.window_units = Number(r.window_units) || 0;
      e.window_shares = Number(r.window_shares) || 0;
      e.cumulative_units = Number(r.cumulative_units) || 0;
      e.cumulative_shares = Number(r.cumulative_shares) || 0;
    }
  } else {
    jsonState.poi_shares = jsonState.poi_shares || [];
    for (const s of jsonState.poi_shares) {
      if (s.coin_id != cid || !s.accepted) continue;
      const ts = Number(s.ts) || 0;
      const e = ensure(s.worker_id);
      const units = Number(s.units) || 0;
      e.cumulative_units += units; e.cumulative_shares++;
      if (ts > unitsCut) e.window_units += units;
      if (ts > sharesCut) e.window_shares++;
    }
  }
  const byWorker = [];
  let networkUnits = 0;
  let networkShares = 0;
  let cumulativeUnits = 0;
  let cumulativeShares = 0;
  for (const e of acc.values()) {
    byWorker.push({
      worker_id: e.worker_id,
      units: e.window_units,
      shares: e.window_shares,
      rate_units: e.window_units / sec,
      share_rate: e.window_shares / shareSec,
      cumulative_units: e.cumulative_units,
      cumulative_shares: e.cumulative_shares,
    });
    networkUnits += e.window_units;
    networkShares += e.window_shares;
    cumulativeUnits += e.cumulative_units;
    cumulativeShares += e.cumulative_shares;
  }
  const networkPoiRate = networkUnits / sec;
  return {
    ok: true,
    coin_id: cid,
    window_seconds: sec,
    share_rate_window_seconds: shareSec,
    target_block_interval_seconds: targetSec,
    by_worker: byWorker,
    network_poi_rate: networkPoiRate,
    network_poi_target: Math.max(1, networkPoiRate * targetSec),
    network_share_rate: networkShares / shareSec,
    cumulative_units: cumulativeUnits,
    cumulative_shares: cumulativeShares,
  };
}

function getPoiPoolStats(coinId, epoch) {
  const cid = normCoinId(coinId);
  const ep = epoch != null && epoch !== '' ? Number(epoch) : null;
  if (driver === 'sqlite') {
    const where = ep != null ? 'WHERE coin_id=? AND epoch=?' : 'WHERE coin_id=?';
    const args = ep != null ? [cid, ep] : [cid];
    // Units/shares are accounting totals and remain visible. Worker counts are
    // live roster counts: a worker inactive for more than five minutes is
    // hidden everywhere public until it checks in again.
    const totals = db.prepare(`SELECT COUNT(*) shares, COALESCE(SUM(units),0) units FROM poi_shares ${where} AND accepted=1`).get(...args);
    const byRole = db.prepare(`SELECT role, COUNT(*) shares, COALESCE(SUM(units),0) units FROM poi_shares ${where} AND accepted=1 GROUP BY role`).all(...args);
    const activeCut = now() - ACTIVE_WINDOW_MS;
    const workers = db.prepare(`SELECT role, COALESCE(SUM(CASE WHEN active=1 AND last_seen>? THEN 1 ELSE 0 END),0) c, COALESCE(SUM(CASE WHEN active=1 AND last_seen>? THEN 1 ELSE 0 END),0) active FROM poi_workers WHERE coin_id=? GROUP BY role`).all(activeCut, activeCut, cid);
    totals.workers = workers.reduce((a, r) => a + Number(r.active || 0), 0);
    totals.miners = db.prepare(`SELECT COUNT(DISTINCT address) c FROM poi_workers WHERE coin_id=? AND active=1 AND last_seen>?`).get(cid, activeCut).c;
    const activeByRole = new Map(workers.map(r => [String(r.role), Number(r.active || 0)]));
    for (const r of byRole) r.workers = activeByRole.get(String(r.role)) || 0;
    return {ok: true, coin_id: cid, epoch: ep, totals, by_role: byRole, workers};
  }
  jsonState.poi_shares = jsonState.poi_shares || [];
  jsonState.poi_workers = jsonState.poi_workers || [];
  const shares = jsonState.poi_shares.filter(s => s.coin_id == cid && s.accepted && (ep == null || Number(s.epoch) === ep));
  const totals = {shares: shares.length, units: shares.reduce((a,s)=>a+Number(s.units||0),0)};
  const byRoleMap = {};
  for (const s of shares) { const k=s.role||'unknown'; byRoleMap[k]=byRoleMap[k]||{role:k,shares:0,units:0,workers:new Set()}; byRoleMap[k].shares++; byRoleMap[k].units+=Number(s.units||0); byRoleMap[k].workers.add(s.worker_id); }
  const activeCut = now() - ACTIVE_WINDOW_MS;
  const ws = jsonState.poi_workers.filter(w => w.coin_id == cid);
  const byRoleW = {};
  const activeAddresses = new Set();
  for (const w of ws) {
    const k=w.role||'unknown';
    byRoleW[k]=byRoleW[k]||{role:k,c:0,active:0};
    if (w.active && Number(w.last_seen||0)>activeCut) {
      byRoleW[k].active++;
      if (w.address) activeAddresses.add(String(w.address));
    }
  }
  totals.workers = Object.values(byRoleW).reduce((a,r)=>a+r.active,0);
  totals.miners = activeAddresses.size;
  const byRole = Object.values(byRoleMap).map(r=>({role:r.role,shares:r.shares,units:r.units,workers:byRoleW[r.role] ? byRoleW[r.role].active : 0}));
  return {ok: true, coin_id: cid, epoch: ep, totals, by_role: byRole, workers: Object.values(byRoleW)};
}

// Compare declared capacity with the verified pool-observed throughput. This
// is advisory only: PoI Power comes from verified measurements, and this check
// never changes authorization, contribution units, or rewards.
function declarationStatus(declaredMbps, measuredMbps) {
  const declared = normNonnegative(declaredMbps);
  const measured = normNonnegative(measuredMbps);
  if (declared <= 0 || measured <= 0) return {status: 'not_available', warning: ''};
  const ratio = declared / measured;
  if (ratio <= 1.5) return {status: 'matched', warning: ''};
  if (ratio <= 3) return {
    status: 'above_measured',
    warning: 'Declared capacity is higher than verified throughput. PoI Power uses the verified value and this check does not change authorization or rewards.',
  };
  return {
    status: 'mismatch',
    warning: 'Declared capacity is much higher than verified throughput. PoI Power uses the verified value and this check does not change authorization or rewards.',
  };
}

// Store a pool-observed speedtest result for a worker. The wallet cannot set
// these values directly; the pool computes them from its own byte counters.
function recordPoiMeasurement({
  workerId, authToken, status, downloadMbps, uploadMbps, rttMs, jitterMs,
  downloadBytes, uploadBytes, durationMs, evidenceHash, reason,
} = {}) {
  const w = authenticatePoiWorker(workerId, authToken);
  const ts = now();
  const st = String(status || 'failed') === 'measured' ? 'measured' : 'failed';
  const dl = normNonnegative(downloadMbps);
  const ul = normNonnegative(uploadMbps);
  const rtt = Number(rttMs);
  const jitter = Number(jitterMs);
  const rttVal = Number.isFinite(rtt) && rtt >= 0 ? rtt : -1;
  const jitterVal = Number.isFinite(jitter) && jitter >= 0 ? jitter : -1;
  const bytesDl = normNonnegative(downloadBytes);
  const bytesUl = normNonnegative(uploadBytes);
  const dur = normNonnegative(durationMs);
  const ev = String(evidenceHash || '').trim().toLowerCase();
  const note = String(reason || '').trim().slice(0, 500);
  const declared = normNonnegative(w.declared_mbps != null ? w.declared_mbps : (safeJson(w.meta_json, {}).declared_mbps));
  const check = declarationStatus(declared, Math.max(dl, ul));
  if (driver === 'sqlite') {
    db.prepare(`UPDATE poi_workers SET measured_download_mbps=?, measured_upload_mbps=?, measured_rtt_ms=?, measured_jitter_ms=?, measured_bytes_download=?, measured_bytes_upload=?, measured_duration_ms=?, measurement_ts=?, measurement_status=?, measurement_reason=? WHERE worker_id=?`)
      .run(dl, ul, rttVal, jitterVal, bytesDl, bytesUl, dur, ts, st, note, w.worker_id);
  } else {
    const row = (jsonState.poi_workers || []).find(x => x.worker_id === w.worker_id);
    if (row) Object.assign(row, {
      measured_download_mbps: dl,
      measured_upload_mbps: ul,
      measured_rtt_ms: rttVal,
      measured_jitter_ms: jitterVal,
      measured_bytes_download: bytesDl,
      measured_bytes_upload: bytesUl,
      measured_duration_ms: dur,
      measurement_ts: ts,
      measurement_status: st,
      measurement_reason: note,
    });
  }
  return {
    ok: true,
    worker_id: w.worker_id,
    measurement_status: st,
    measured_download_mbps: dl,
    measured_upload_mbps: ul,
    measured_rtt_ms: rttVal >= 0 ? rttVal : null,
    measured_jitter_ms: jitterVal >= 0 ? jitterVal : null,
    declared_mbps: declared,
    declaration_status: check.status,
    declaration_warning: check.warning,
    evidence_hash_hex: /^[0-9a-f]{64}$/.test(ev) ? ev : '',
    measurement_ts: ts,
  };
}

// Detail for a single PoI worker: profile, totals, epoch breakdown, recent shares.
function getPoiWorkerDetail(coinId, workerId, opts = {}) {
  const cid = normCoinId(coinId);
  const wid = String(workerId || '').trim();
  if (!wid) throw new Error('worker_id required');
  const limit = Math.max(1, Math.min(200, Number(opts.limit) || 50));
  if (driver === 'sqlite') {
    const w = db.prepare(`SELECT worker_id,operator_id,role,active,registered_at,last_seen,coin_id,capacity_bytes,declared_mbps,worker_name,address,measured_download_mbps,measured_upload_mbps,measured_rtt_ms,measured_jitter_ms,measured_bytes_download,measured_bytes_upload,measured_duration_ms,measurement_ts,measurement_status,measurement_reason,meta_json FROM poi_workers WHERE coin_id=? AND worker_id=?`).get(cid, wid);
    if (!w) return {ok: false, error: 'worker not found'};
    const totals = db.prepare(`SELECT COUNT(*) shares, COALESCE(SUM(units),0) units, MAX(ts) last_share_ts, COALESCE(AVG(bandwidth_milli),0) avg_bandwidth_milli, COALESCE(AVG(uptime_milli),0) avg_uptime_milli, COALESCE(AVG(latency_milli),0) avg_latency_milli, COALESCE(AVG(relay_milli),0) avg_relay_milli, COALESCE(AVG(score_milli),0) avg_score_milli FROM poi_shares WHERE coin_id=? AND worker_id=? AND accepted=1`).get(cid, wid);
    const epochs = db.prepare(`SELECT epoch, COUNT(*) shares, COALESCE(SUM(units),0) units, MAX(ts) last_ts FROM poi_shares WHERE coin_id=? AND worker_id=? AND accepted=1 GROUP BY epoch ORDER BY epoch DESC LIMIT 20`).all(cid, wid);
    const shares = db.prepare(`SELECT id,ts,epoch,units,evidence_hash_hex,bandwidth_milli,uptime_milli,latency_milli,relay_milli,score_milli,accepted,reject_reason FROM poi_shares WHERE coin_id=? AND worker_id=? ORDER BY ts DESC LIMIT ?`).all(cid, wid, limit);
    const check = declarationStatus(w.declared_mbps, Math.max(Number(w.measured_download_mbps || 0), Number(w.measured_upload_mbps || 0)));
    return {ok: true, coin_id: cid, worker: {...w, meta: safeJson(w.meta_json, {}), declaration_status: check.status, declaration_warning: check.warning}, totals, epochs, shares};
  }
  jsonState.poi_workers = jsonState.poi_workers || [];
  jsonState.poi_shares = jsonState.poi_shares || [];
  const w = jsonState.poi_workers.find(x => x.coin_id == cid && x.worker_id === wid);
  if (!w) return {ok: false, error: 'worker not found'};
  const ss = jsonState.poi_shares.filter(s => s.coin_id == cid && s.worker_id === wid);
  const accepted = ss.filter(s => s.accepted);
  const avg = (k) => accepted.length ? accepted.reduce((a,s)=>a+Number(s[k]||0),0)/accepted.length : 0;
  const totals = {shares: accepted.length, units: accepted.reduce((a,s)=>a+Number(s.units||0),0), last_share_ts: accepted.reduce((a,s)=>Math.max(a,Number(s.ts)||0),0)||null, avg_bandwidth_milli: avg('bandwidth_milli'), avg_uptime_milli: avg('uptime_milli'), avg_latency_milli: avg('latency_milli'), avg_relay_milli: avg('relay_milli'), avg_score_milli: avg('score_milli')};
  const check = declarationStatus(w.declared_mbps, Math.max(Number(w.measured_download_mbps || 0), Number(w.measured_upload_mbps || 0)));
  return {ok: true, coin_id: cid, worker: {...w, meta: safeJson(w.meta_json, {}), declaration_status: check.status, declaration_warning: check.warning}, totals, epochs: [], shares: ss.slice(-limit).reverse()};
}

// Per-worker PoI list for the workers page. Aggregates accepted shares so the
// dashboard shows internet contribution (units) instead of PoW hashrate.
function listPoiWorkers(coinId, opts = {}) {
  const cid = normCoinId(coinId);
  const limit = Math.max(1, Math.min(500, Number(opts.limit) || 100));
  const offset = Math.max(0, Number(opts.offset) || 0);
  const q = String(opts.q || '').trim().toLowerCase();
  const role = String(opts.role || '').trim();
  const includeOffline = opts.includeOffline === true;
  const activeCut = now() - ACTIVE_WINDOW_MS;
  if (driver === 'sqlite') {
    let where = 'WHERE w.coin_id=?';
    const args = [cid];
    if (role) { where += ' AND w.role=?'; args.push(role); }
    if (q) { where += ' AND (LOWER(w.worker_id) LIKE ? OR LOWER(w.operator_id) LIKE ? OR LOWER(COALESCE(w.worker_name,\'\')) LIKE ? OR LOWER(COALESCE(w.address,\'\')) LIKE ?)'; args.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`); }
    const liveOnly = includeOffline ? '' : ' AND w.active=1 AND w.last_seen>?';
    const liveArgs = includeOffline ? args : [...args, activeCut];
    const total = db.prepare(`SELECT COUNT(*) c FROM poi_workers w ${where}${liveOnly}`).get(...liveArgs);
    const rows = db.prepare(`
      SELECT w.worker_id, w.worker_name, w.address, w.operator_id, w.role, w.active, w.registered_at, w.last_seen, w.capacity_bytes,
             w.declared_mbps, w.measured_download_mbps, w.measured_upload_mbps, w.measured_rtt_ms, w.measured_jitter_ms,
             w.measured_bytes_download, w.measured_bytes_upload, w.measured_duration_ms,
             w.measurement_ts, w.measurement_status,
             COALESCE(s.shares,0) shares, COALESCE(s.units,0) units, s.last_share_ts
      FROM poi_workers w
      LEFT JOIN (
        SELECT worker_id, role, COUNT(*) shares, COALESCE(SUM(units),0) units, MAX(ts) last_share_ts
        FROM poi_shares WHERE coin_id=? AND accepted=1 GROUP BY worker_id, role
      ) s ON s.worker_id=w.worker_id AND s.role=w.role
      ${where}${liveOnly}
      ORDER BY units DESC, w.last_seen DESC
      LIMIT ? OFFSET ?`).all(cid, ...liveArgs, limit, offset);
    const workers = rows.map(w => {
      const check = declarationStatus(w.declared_mbps, Math.max(Number(w.measured_download_mbps || 0), Number(w.measured_upload_mbps || 0)));
      return {...w, status: (w.active ? 1 : 0) && Number(w.last_seen || 0) > activeCut ? 'online' : 'offline',
        declaration_status: check.status, declaration_warning: check.warning};
    });
    return {ok: true, coin_id: cid, total: total ? total.c : rows.length, workers};
  }
  jsonState.poi_workers = jsonState.poi_workers || [];
  jsonState.poi_shares = jsonState.poi_shares || [];
  const ws = jsonState.poi_workers.filter(w => w.coin_id == cid && (!role || w.role === role)
    && (includeOffline || ((w.active ? 1 : 0) && isRecentlySeen(w.last_seen)))
    && (!q || String(w.worker_id).toLowerCase().includes(q) || String(w.operator_id).toLowerCase().includes(q) || String(w.worker_name||'').toLowerCase().includes(q) || String(w.address||'').toLowerCase().includes(q)));
  const rows = ws.map(w => {
    const shares = jsonState.poi_shares.filter(s => s.worker_id === w.worker_id && s.role === w.role && s.coin_id == cid && s.accepted);
    const last_seen = Number(w.last_seen || 0);
    const check = declarationStatus(w.declared_mbps, Math.max(Number(w.measured_download_mbps || 0), Number(w.measured_upload_mbps || 0)));
    return {...w, shares: shares.length, units: shares.reduce((a,s)=>a+Number(s.units||0),0), last_share_ts: shares.reduce((a,s)=>Math.max(a, Number(s.ts)||0), 0) || null, status: (w.active ? 1 : 0) && last_seen > activeCut ? 'online' : 'offline', declaration_status: check.status, declaration_warning: check.warning};
  }).sort((a,b)=>b.units-a.units);
  return {ok: true, coin_id: cid, total: rows.length, workers: rows.slice(offset, offset + limit)};
}

// Contribution (units) time series for the PoI chart on the overview page.
function getPoiShareSeries(coinId, opts = {}) {
  const cid = normCoinId(coinId);
  const range = String(opts.range || '24h');
  const rangeSec = ({'1h':3600,'6h':21600,'24h':86400,'7d':604800,'30d':2592000})[range] || 86400;
  const bucket = rangeSec <= 21600 ? 300 : (rangeSec <= 86400 ? 900 : (rangeSec <= 604800 ? 3600 : 21600));
  const since = now() - rangeSec * 1000;
  if (driver === 'sqlite') {
    const rows = db.prepare(`SELECT CAST((ts / ?) AS INTEGER) * ? AS bucket_ts, COALESCE(SUM(units),0) u
      FROM poi_shares WHERE coin_id=? AND accepted=1 AND ts > ? GROUP BY bucket_ts ORDER BY bucket_ts ASC`)
      .all(bucket * 1000, bucket, cid, since);
    const map = new Map(rows.map(r => [Number(r.bucket_ts), Number(r.u || 0)]));
    const points = [];
    const start = Math.floor(since / (bucket * 1000)) * bucket;

    const end = Math.floor(now() / (bucket * 1000)) * bucket;
    for (let t = start; t <= end; t += bucket) points.push({ts: t * 1000, units: map.get(t) || 0});
    return {range, bucketSec: bucket, series: 'poi_units', points};
  }
  jsonState.poi_shares = jsonState.poi_shares || [];
  const buckets = new Map();
  for (const s of jsonState.poi_shares) {
    if (s.coin_id != cid || !s.accepted || s.ts <= since) continue;
    const b = Math.floor(s.ts / (bucket * 1000)) * bucket;
    buckets.set(b, (buckets.get(b) || 0) + Number(s.units || 0));
  }
  const points = [];
  const start = Math.floor(since / (bucket * 1000)) * bucket;

  const end = Math.floor(now() / (bucket * 1000)) * bucket;
  for (let t = start; t <= end; t += bucket) points.push({ts: t * 1000, units: buckets.get(t) || 0});
  return {range, bucketSec: bucket, series: 'poi_units', points};
}

function _raw() { return db; }
function _json() { return jsonState; }

module.exports = {
  init, close, setPrimaryCoin, getPrimaryCoin,
  recordShare, recordBlock, recordPoiBlock, hasAcceptedBlockAtHeight, getAcceptedBlockAtHeight, getMaxAcceptedBlockHeight, updateBlockChainData, updateBlockHash, acceptedBlockCount, lastAcceptedBlockTs, recordPayment, recordPoolStatsSample,
  getOverview, getMiners, getWorkers, getBlocks, getPayments,
  computeHashrate, getCoinDashboardStats, getWalletStats,
  queryMiners, queryWorkers, queryBlocks, queryPayments,
  getRoundShareStats, getPayoutWindowStats,
  getLeaderboard, getHashrateSeries,
  parseCapacityBytes, registerPoiWorker, getPoiWorkerPolicyCounts, updatePoiWorkerCapacity, getPoiPoolSize,
  authenticatePoiWorker, getPoiWorkerIdentityBinding, setPoiWorkerOffline, submitPoiShare, rejectPoiShare,
  getPoiPoolStats, getPoiRateStats, getPoiWorkerDetail, listPoiWorkers,
  getPoiShareSeries, declarationStatus, recordPoiMeasurement,
  _raw, _json,
  get driver() { return driver; },
  get primaryCoin() { return primaryCoinCtx; },
};
