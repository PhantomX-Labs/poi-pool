'use strict';

const fs = require('fs');
const path = require('path');
const logger = require('../logger');
const cryptoUtil = require('../crypto_util');

function now() { return Date.now(); }

class AdminStore {
  constructor(dbModule) {
    this.db = dbModule;
  }
  get driver() { return this.db.driver; }
  get raw() { return this.db._raw(); }
  get json() { return this.db._json(); }

  ensureInitialized(cfg) {
    // schema already created in db.init for sqlite; ensure json collections
    if (this.driver === 'json') {
      const j = this.json;
      j.settings = j.settings || {}; j.coins = j.coins || []; j.fee_history = j.fee_history || [];
      j.admin_users = j.admin_users || []; j.admin_sessions = j.admin_sessions || [];
      j.audit_logs = j.audit_logs || []; j.auth_logs = j.auth_logs || []; j.app_logs = j.app_logs || [];
      j.pool_stats_history = j.pool_stats_history || [];
      j._seq = j._seq || {coins:1,fee_history:1,admin_users:1,audit_logs:1,auth_logs:1,app_logs:1};
      // ensure visibility defaults for existing coins
      j.coins.forEach(c => { c.public_visibility = Object.assign(this._defaultVisibility(), c.public_visibility || {}); if (c.explorer_url == null) c.explorer_url = ''; if (c.network_stats_api == null) c.network_stats_api = ''; });
    } else {
      // ensure columns exist for older dbs (db.migrateSqlite also runs, but be defensive)
      for (const [col, def] of [['fee_enabled','INTEGER DEFAULT 1'], ['explorer_url',"TEXT DEFAULT ''"], ['network_stats_api',"TEXT DEFAULT ''"], ['public_visibility',"TEXT DEFAULT '{}'"], ['sort_order','INTEGER DEFAULT 0']]) {
        try { this.raw.prepare(`SELECT ${col} FROM coins LIMIT 1`).get(); } catch (_) { try { this.raw.exec(`ALTER TABLE coins ADD COLUMN ${col} ${def}`); } catch (__) {} }
      }
    }
    this.seedDefaults(cfg);
    this.migrateCoinDaemonConfigs(cfg);
  }

  // Older installations kept the node credentials in config/pool.yaml/.env.
  // Copy them into each coin's daemon_config once so the Admin Panel becomes
  // the single place to manage RPC endpoints.
  migrateCoinDaemonConfigs(cfg) {
    const net = (cfg && cfg.network) || {};
    if (!net.rpc_url && !net.rpc_user && !net.rpc_password) return;
    for (const coin of this.listCoins()) {
      const current = coin.daemon_config || {};
      const next = Object.assign({}, current);
      let changed = false;
      if (!next.rpc_url && net.rpc_url) { next.rpc_url = net.rpc_url; changed = true; }
      if (!next.rpc_user && net.rpc_user) { next.rpc_user = net.rpc_user; changed = true; }
      if (!next.rpc_password && net.rpc_password) { next.rpc_password = net.rpc_password; changed = true; }
      if ((next.rpc_timeout == null || next.rpc_timeout === '') && net.timeout) { next.rpc_timeout = Number(net.timeout) || 30000; changed = true; }
      if (!next.failover_mode) { next.failover_mode = 'auto'; changed = true; }
      if (changed) this.updateCoin(coin.id, {daemon_config: next});
    }
  }

  seedDefaults(cfg) {
    const defaults = this.defaultSettings(cfg);
    for (const [k, v] of Object.entries(defaults)) {
      if (this.getSetting(k) === undefined) this.setSetting(k, v);
    }
    if (this.listCoins().length === 0) this.seedCoinFromCfg(cfg);
    // Make the active coin explicit so the Admin Panel and mining runtime
    // agree on which coin is served after the first start.
    if (this.getSetting('active_coin_id') === undefined) {
      const coins = this.listCoins();
      const pick = coins.find(c => c.enabled) || coins[0];
      if (pick) this.setSetting('active_coin_id', Number(pick.id));
    }
    if (this.listAdminUsers().length === 0) this.createInitialAdmin(cfg);
    this.ensureEnvAdmin(cfg);
  }

  defaultSettings(cfg) {
    return {
      website_name: (cfg.pool && cfg.pool.name) || 'PhantomX Pool',
      website_description: 'Professional mining pool — secure, reliable, and easy to manage.',
      website_logo: '',
      maintenance_mode: false,
      global_pool_fee: (cfg.rewards && cfg.rewards.pool_fee != null) ? Number(cfg.rewards.pool_fee) : 1.0,
      fee_enabled: true,
      minimum_payout: (cfg.rewards && cfg.rewards.minimum_payout != null) ? Number(cfg.rewards.minimum_payout) : 0.01,
      default_currency: 'USD',
      api_config: {public_status: true},
      pool_config: {
        target_share_time: cfg.mining && cfg.mining.target_share_time,
        retarget_time: cfg.mining && cfg.mining.retarget_time,
        vardiff: cfg.mining ? !!cfg.mining.vardiff : true,
        max_connections: cfg.mining && cfg.mining.max_connections,
      },
      notification_settings: {enabled: false},
      mining_config: {
        min_difficulty: cfg.mining && cfg.mining.min_difficulty,
        max_difficulty: cfg.mining && cfg.mining.max_difficulty,
        default_difficulty: cfg.mining && cfg.mining.default_difficulty,
      },
      daemon_connection_settings: {
        rpc_url: cfg.network && cfg.network.rpc_url || '',
        rpc_user_configured: !!(cfg.network && cfg.network.rpc_user),
        rpc_password_configured: !!(cfg.network && cfg.network.rpc_password),
      },
      session_timeout_minutes: 60,
    };
  }

  seedCoinFromCfg(cfg) {
    // Advertise the public hostname; stratum.host remains the local bind address.
    const host = (cfg.pool && cfg.pool.public_host) ||
      ((cfg.stratum && cfg.stratum.host && cfg.stratum.host !== '0.0.0.0') ? cfg.stratum.host : 'pool.phantomx.biz.id');
    const port = (cfg.stratum && cfg.stratum.port) || 3333;
    const c = {
      name: (cfg.pool && cfg.pool.name) ? cfg.pool.name.replace(/\s*Pool\s*$/i,'').trim() || 'PhantomX' : 'PhantomX',
      // Single coin: PhantomX (PHX).
      symbol: 'PHX',
      logo: '',
      algorithm: (cfg.algorithm && cfg.algorithm.name) || 'phr-256-yp',
      enabled: 1,
      pool_address: `stratum+tcp://${host}:${port}`,
      pool_port: port,
      stratum_host: (cfg.stratum && cfg.stratum.host) || '0.0.0.0',
      min_payout: (cfg.rewards && cfg.rewards.minimum_payout) || 0.01,
      fee_percent: (cfg.rewards && cfg.rewards.pool_fee) || 1.0,
      fee_enabled: 1,
      pool_script_hex: (cfg.mining && (cfg.mining.pool_script_hex || '')) || (cfg.rewards && cfg.rewards.pool_script_hex) || '',
      coin_config: {note: 'Seeded from existing pool.yaml'},
      wallet_config: {},
      daemon_config: {
        rpc_url: cfg.network && cfg.network.rpc_url || '',
        rpc_user: cfg.network && cfg.network.rpc_user || '',
        rpc_password: cfg.network && cfg.network.rpc_password || '',
        rpc_timeout: cfg.network && cfg.network.timeout || 30000,
        backup_rpc_url: '',
        backup_rpc_user: '',
        backup_rpc_password: '',
        backup_rpc_timeout: 30000,
        failover_mode: 'auto',
      },
      stratum_config: {tls: !!(cfg.stratum && cfg.stratum.tls), port},
      explorer_url: '',
      network_stats_api: '',
      public_visibility: this._defaultVisibility(),
      sort_order: 0,
    };
    try { this.createCoin(c, {system: true}); } catch (e) { logger.warn('admin', 'Failed to seed coin: %s', [e.message]); }
  }

  createInitialAdmin(cfg) {
    const username = process.env.POOL_ADMIN_USER || 'admin';
    let password = process.env.POOL_ADMIN_PASSWORD || '';
    let generated = false;
    if (!password) { password = cryptoUtil.randomToken(6); generated = true; }
    const hash = cryptoUtil.hashPassword(password);
    this.createAdminUser({username, password_hash: hash, role: 'superadmin'});
    if (generated) {
      try {
        const p = path.join(cfg._root || process.cwd(), 'data', '.initial_admin_password');
        fs.mkdirSync(path.dirname(p), {recursive: true});
        fs.writeFileSync(p, `username=${username}\npassword=${password}\n`, {mode: 0o600});
      } catch (_) {}
      logger.warn('admin', 'Initial super admin created: username=%s (password saved to data/.initial_admin_password). CHANGE IT IMMEDIATELY.', [username]);
      console.log('\n*** INITIAL ADMIN CREDENTIALS ***');
      console.log('Username:', username);
      console.log('Password:', password);
      console.log('Saved to: data/.initial_admin_password\n');
    }
  }

  // .env is the place for the admin login only. If the configured username
  // does not exist yet, create it; password resets from .env require the
  // explicit POOL_ADMIN_FORCE_SYNC=true flag so Admin Panel changes are kept.
  ensureEnvAdmin(cfg) {
    const username = String(process.env.POOL_ADMIN_USER || '').trim();
    const password = String(process.env.POOL_ADMIN_PASSWORD || '');
    if (!username || !password) return;
    const existing = this.getAdminUserByUsername(username);
    if (!existing) {
      try {
        this.createAdminUser({username, password_hash: cryptoUtil.hashPassword(password), role: 'superadmin'});
        logger.warn('admin', 'Admin account %s created from .env. Update .env if the password is changed later.', [username]);
      } catch (e) {
        logger.warn('admin', 'Failed to create admin account from .env: %s', [e.message]);
      }
      return;
    }
    const forceSync = String(process.env.POOL_ADMIN_FORCE_SYNC || '').toLowerCase() === 'true';
    if (forceSync && !cryptoUtil.verifyPassword(password, existing.password_hash)) {
      this.updateAdminUser(existing.id, {password_hash: cryptoUtil.hashPassword(password), role: existing.role || 'superadmin'});
      logger.warn('admin', 'Password for %s was reset from .env (POOL_ADMIN_FORCE_SYNC=true).', [username]);
    }
  }

  // Settings
  getSetting(key) {
    if (this.driver === 'sqlite') {
      const row = this.raw.prepare('SELECT value FROM settings WHERE key=?').get(key);
      if (!row) return undefined;
      try { return JSON.parse(row.value); } catch (_) { return row.value; }
    }
    return Object.prototype.hasOwnProperty.call(this.json.settings, key) ? this.json.settings[key] : undefined;
  }
  setSetting(key, value) {
    const ts = now();
    if (this.driver === 'sqlite') {
      this.raw.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
        .run(key, JSON.stringify(value), ts);
    } else {
      this.json.settings[key] = value;
    }
  }
  getAllSettings() {
    if (this.driver === 'sqlite') {
      const rows = this.raw.prepare('SELECT key,value FROM settings').all();
      const out = {};
      for (const r of rows) { try { out[r.key] = JSON.parse(r.value); } catch (_) { out[r.key] = r.value; } }
      return out;
    }
    return {...this.json.settings};
  }

  // Coins
  _defaultVisibility() {
    return {
      publicMinerList: true,
      publicWalletAddress: true,
      publicWorkerName: true,
      publicPaymentHistory: false,
      publicBlockInformation: true,
    };
  }
  _coinOut(r) {
    if (!r) return null;
    const jparse = (v,d={}) => { try { return typeof v==='string'?JSON.parse(v||'{}'): (v||d); } catch(_){ return d; } };
    const vis = Object.assign(this._defaultVisibility(), jparse(r.public_visibility, {}));
    return {
      ...r,
      enabled: !!Number(r.enabled),
      fee_enabled: r.fee_enabled == null ? true : !!Number(r.fee_enabled),
      fee_percent: Number(r.fee_percent||0),
      min_payout: Number(r.min_payout||0),
      pool_port: Number(r.pool_port||0),
      explorer_url: r.explorer_url || '',
      network_stats_api: r.network_stats_api || '',
      public_visibility: vis,
      sort_order: Number(r.sort_order||0),
      coin_config: jparse(r.coin_config),
      wallet_config: jparse(r.wallet_config),
      daemon_config: jparse(r.daemon_config),
      stratum_config: jparse(r.stratum_config),
    };
  }
  listCoins() {
    if (this.driver === 'sqlite') return this.raw.prepare('SELECT * FROM coins ORDER BY sort_order ASC, id ASC').all().map(r=>this._coinOut(r));
    return [...this.json.coins].sort((a,b)=>(Number(a.sort_order||0)-Number(b.sort_order||0)) || (a.id-b.id)).map(r=>this._coinOut(r));
  }
  getCoin(id) {
    if (this.driver === 'sqlite') { const r = this.raw.prepare('SELECT * FROM coins WHERE id=?').get(id); return r ? this._coinOut(r) : null; }
    return this._coinOut(this.json.coins.find(c=>String(c.id)===String(id)) || null);
  }
  createCoin(data) {
    const ts = now();
    const vis = Object.assign(this._defaultVisibility(), (data && data.public_visibility) || {});
    const row = {
      name: data.name || 'New Coin', symbol: String(data.symbol||'').toUpperCase(), logo: data.logo||'',
      algorithm: data.algorithm||'', enabled: data.enabled ? 1 : 0, pool_address: data.pool_address||'',
      pool_port: Number(data.pool_port||0), stratum_host: data.stratum_host||'0.0.0.0',
      min_payout: Number(data.min_payout||0), fee_percent: Number(data.fee_percent!=null?data.fee_percent:0),
      fee_enabled: data.fee_enabled===false ? 0 : 1,
      pool_script_hex: data.pool_script_hex||'',
      coin_config: JSON.stringify(data.coin_config||{}), wallet_config: JSON.stringify(data.wallet_config||{}),
      daemon_config: JSON.stringify(data.daemon_config||{}), stratum_config: JSON.stringify(data.stratum_config||{}),
      explorer_url: String(data.explorer_url||''),
      network_stats_api: String(data.network_stats_api||''),
      public_visibility: JSON.stringify(vis),
      sort_order: Number(data.sort_order||0),
      created_at: ts, updated_at: ts,
    };
    if (this.driver === 'sqlite') {
      const info = this.raw.prepare(`INSERT INTO coins(name,symbol,logo,algorithm,enabled,pool_address,pool_port,stratum_host,min_payout,fee_percent,fee_enabled,pool_script_hex,coin_config,wallet_config,daemon_config,stratum_config,explorer_url,network_stats_api,public_visibility,sort_order,created_at,updated_at)
        VALUES(@name,@symbol,@logo,@algorithm,@enabled,@pool_address,@pool_port,@stratum_host,@min_payout,@fee_percent,@fee_enabled,@pool_script_hex,@coin_config,@wallet_config,@daemon_config,@stratum_config,@explorer_url,@network_stats_api,@public_visibility,@sort_order,@created_at,@updated_at)`).run(row);
      return this.getCoin(info.lastInsertRowid);
    }
    row.id = this.json._seq.coins++;
    this.json.coins.push({...row, enabled: !!row.enabled, fee_enabled: !!row.fee_enabled, coin_config: JSON.parse(row.coin_config), wallet_config: JSON.parse(row.wallet_config), daemon_config: JSON.parse(row.daemon_config), stratum_config: JSON.parse(row.stratum_config), public_visibility: JSON.parse(row.public_visibility)});
    return this.getCoin(row.id);
  }
  updateCoin(id, data) {
    const existing = this.getCoin(id);
    if (!existing) return null;
    const ts = now();
    const vis = Object.assign(this._defaultVisibility(), existing.public_visibility || {}, (data && data.public_visibility) || {});
    const merged = {...existing, ...data, public_visibility: vis, updated_at: ts};
    const row = {
      id, name: merged.name, symbol: String(merged.symbol||'').toUpperCase(), logo: merged.logo||'', algorithm: merged.algorithm||'',
      enabled: merged.enabled ? 1 : 0, pool_address: merged.pool_address||'', pool_port: Number(merged.pool_port||0), stratum_host: merged.stratum_host||'0.0.0.0',
      min_payout: Number(merged.min_payout||0), fee_percent: Number(merged.fee_percent||0), fee_enabled: merged.fee_enabled ? 1 : 0,
      pool_script_hex: merged.pool_script_hex||'',
      coin_config: JSON.stringify(merged.coin_config||{}), wallet_config: JSON.stringify(merged.wallet_config||{}),
      daemon_config: JSON.stringify(merged.daemon_config||{}), stratum_config: JSON.stringify(merged.stratum_config||{}),
      explorer_url: String(merged.explorer_url||''), network_stats_api: String(merged.network_stats_api||''),
      public_visibility: JSON.stringify(vis), sort_order: Number(merged.sort_order||0),
      updated_at: ts,
    };
    if (this.driver === 'sqlite') {
      this.raw.prepare(`UPDATE coins SET name=@name,symbol=@symbol,logo=@logo,algorithm=@algorithm,enabled=@enabled,pool_address=@pool_address,pool_port=@pool_port,stratum_host=@stratum_host,min_payout=@min_payout,fee_percent=@fee_percent,fee_enabled=@fee_enabled,pool_script_hex=@pool_script_hex,coin_config=@coin_config,wallet_config=@wallet_config,daemon_config=@daemon_config,stratum_config=@stratum_config,explorer_url=@explorer_url,network_stats_api=@network_stats_api,public_visibility=@public_visibility,sort_order=@sort_order,updated_at=@updated_at WHERE id=@id`).run(row);
      return this.getCoin(id);
    }
    const idx = this.json.coins.findIndex(c=>String(c.id)===String(id));
    this.json.coins[idx] = {...merged, id: existing.id, symbol: row.symbol};
    return this.getCoin(id);
  }
  deleteCoin(id) {
    if (this.driver === 'sqlite') return this.raw.prepare('DELETE FROM coins WHERE id=?').run(id).changes > 0;
    const before = this.json.coins.length; this.json.coins = this.json.coins.filter(c=>String(c.id)!==String(id)); return this.json.coins.length !== before;
  }

  // Fee history
  addFeeHistory(entry) {
    const row = {ts: now(), scope: entry.scope||'global', coin_id: entry.coin_id||null, coin_symbol: entry.coin_symbol||null, old_fee: Number(entry.old_fee||0), new_fee: Number(entry.new_fee||0), changed_by: entry.changed_by||'system', active: entry.active===false?0:1};
    if (this.driver === 'sqlite') this.raw.prepare('INSERT INTO fee_history(ts,scope,coin_id,coin_symbol,old_fee,new_fee,changed_by,active) VALUES(@ts,@scope,@coin_id,@coin_symbol,@old_fee,@new_fee,@changed_by,@active)').run(row);
    else { row.id = this.json._seq.fee_history++; this.json.fee_history.push(row); }
  }
  listFeeHistory(limit=200) {
    if (this.driver === 'sqlite') return this.raw.prepare('SELECT * FROM fee_history ORDER BY ts DESC LIMIT ?').all(limit);
    return [...this.json.fee_history].sort((a,b)=>b.ts-a.ts).slice(0,limit);
  }

  // Admin users
  listAdminUsers() {
    if (this.driver === 'sqlite') return this.raw.prepare('SELECT id,username,role,created_at,updated_at,last_login FROM admin_users ORDER BY id ASC').all();
    return this.json.admin_users.map(({password_hash,...u})=>u);
  }
  getAdminUserByUsername(username) {
    if (this.driver === 'sqlite') return this.raw.prepare('SELECT * FROM admin_users WHERE username=?').get(username) || null;
    return this.json.admin_users.find(u=>u.username===username) || null;
  }
  getAdminUserById(id) {
    if (this.driver === 'sqlite') return this.raw.prepare('SELECT * FROM admin_users WHERE id=?').get(id) || null;
    return this.json.admin_users.find(u=>String(u.id)===String(id)) || null;
  }
  createAdminUser({username,password_hash,role}) {
    const ts = now(); role = String(role||'viewer').toLowerCase();
    if (role === 'administrator') role = 'admin';
    if (this.driver === 'sqlite') {
      const info = this.raw.prepare('INSERT INTO admin_users(username,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?)').run(username,password_hash,role,ts,ts);
      return this.getAdminUserById(info.lastInsertRowid);
    }
    const u = {id:this.json._seq.admin_users++, username,password_hash,role,created_at:ts,updated_at:ts,last_login:null};
    this.json.admin_users.push(u); return u;
  }
  updateAdminUser(id, fields) {
    const u = this.getAdminUserById(id); if (!u) return null;
    const ts = now();
    let role = fields.role != null ? String(fields.role).toLowerCase() : u.role;
    if (role === 'administrator') role = 'admin';
    const next = {username: fields.username!=null?fields.username:u.username, role, password_hash: fields.password_hash!=null?fields.password_hash:u.password_hash, updated_at: ts};
    if (this.driver === 'sqlite') {
      this.raw.prepare('UPDATE admin_users SET username=?, role=?, password_hash=?, updated_at=? WHERE id=?').run(next.username,next.role,next.password_hash,ts,id);
      return this.getAdminUserById(id);
    }
    const idx = this.json.admin_users.findIndex(x=>String(x.id)===String(id));
    this.json.admin_users[idx] = {...u, ...next};
    return this.json.admin_users[idx];
  }
  deleteAdminUser(id) {
    if (this.driver === 'sqlite') return this.raw.prepare('DELETE FROM admin_users WHERE id=?').run(id).changes>0;
    const b=this.json.admin_users.length; this.json.admin_users=this.json.admin_users.filter(u=>String(u.id)!==String(id)); return this.json.admin_users.length!==b;
  }
  setLastLogin(id) {
    const ts = now();
    if (this.driver === 'sqlite') this.raw.prepare('UPDATE admin_users SET last_login=? WHERE id=?').run(ts,id);
    else { const u=this.getAdminUserById(id); if(u) u.last_login=ts; }
  }

  // Sessions
  createSession(s) {
    const ts = now();
    if (this.driver === 'sqlite') {
      this.raw.prepare('INSERT INTO admin_sessions(token_hash,user_id,username,role,csrf_token,ip,user_agent,created_at,expires_at,last_seen) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(s.token_hash,s.user_id,s.username,s.role,s.csrf_token,s.ip||'',s.user_agent||'',ts,s.expires_at,ts);
    } else {
      this.json.admin_sessions.push({...s, created_at: ts, last_seen: ts});
    }
  }
  getSession(token_hash) {
    if (this.driver === 'sqlite') return this.raw.prepare('SELECT * FROM admin_sessions WHERE token_hash=?').get(token_hash) || null;
    return this.json.admin_sessions.find(s=>s.token_hash===token_hash) || null;
  }
  touchSession(token_hash, expires_at) {
    const ts = now();
    if (this.driver === 'sqlite') this.raw.prepare('UPDATE admin_sessions SET last_seen=?, expires_at=? WHERE token_hash=?').run(ts, expires_at, token_hash);
    else { const s=this.getSession(token_hash); if(s){s.last_seen=ts; s.expires_at=expires_at;} }
  }
  deleteSession(token_hash) {
    if (this.driver === 'sqlite') this.raw.prepare('DELETE FROM admin_sessions WHERE token_hash=?').run(token_hash);
    else this.json.admin_sessions = this.json.admin_sessions.filter(s=>s.token_hash!==token_hash);
  }
  cleanupSessions() {
    const ts = now();
    if (this.driver === 'sqlite') this.raw.prepare('DELETE FROM admin_sessions WHERE expires_at < ?').run(ts);
    else this.json.admin_sessions = this.json.admin_sessions.filter(s=>s.expires_at >= ts);
  }

  addAudit(entry) {
    const row = {ts: now(), user_id: entry.user_id||null, username: entry.username||null, category: entry.category||'admin', action: entry.action||'', details: JSON.stringify(entry.details||{}), ip: entry.ip||''};
    if (this.driver === 'sqlite') this.raw.prepare('INSERT INTO audit_logs(ts,user_id,username,category,action,details,ip) VALUES(@ts,@user_id,@username,@category,@action,@details,@ip)').run(row);
    else { row.id=this.json._seq.audit_logs++; row.details=entry.details||{}; this.json.audit_logs.push(row); }
  }
  addAuthLog(entry) {
    const row = {ts: now(), username: entry.username||'', success: entry.success?1:0, ip: entry.ip||'', reason: entry.reason||''};
    if (this.driver === 'sqlite') this.raw.prepare('INSERT INTO auth_logs(ts,username,success,ip,reason) VALUES(@ts,@username,@success,@ip,@reason)').run(row);
    else { row.id=this.json._seq.auth_logs++; this.json.auth_logs.push(row); }
  }
  addAppLog(entry) {
    const row = {ts: entry.ts||now(), level: entry.level||'info', category: entry.category||'system', message: String(entry.message||''), meta: JSON.stringify(entry.meta||{})};
    try {
      if (this.driver === 'sqlite') this.raw.prepare('INSERT INTO app_logs(ts,level,category,message,meta) VALUES(@ts,@level,@category,@message,@meta)').run(row);
      else { row.id=this.json._seq.app_logs++; row.meta=entry.meta||{}; this.json.app_logs.push(row); }
    } catch (_) {}
  }
  queryLogs({type='app', category, level, q, from, to, limit=200, offset=0} = {}) {
    limit = Math.min(Number(limit)||200, 1000); offset = Number(offset)||0;
    if (this.driver === 'sqlite') {
      let table='app_logs', cols='id,ts,level,category,message,meta';
      if (type==='audit') { table='audit_logs'; cols='id,ts,user_id,username,category,action,details,ip'; }
      if (type==='auth') { table='auth_logs'; cols='id,ts,username,success,ip,reason'; }
      if (type==='config') { table='audit_logs'; cols='id,ts,user_id,username,category,action,details,ip'; }
      const where=[]; const params=[];
      if (type==='config') { where.push("(category='configuration' OR action LIKE 'update_settings%' OR action LIKE '%coin%' OR action LIKE '%fee%')"); }
      if (category) { if (table==='audit_logs' && type!=='config') { where.push('(category=? OR action LIKE ?)'); params.push(category, `%${category}%`); } else if (table==='app_logs') { where.push('category=?'); params.push(category); } }
      if (level && table==='app_logs') { where.push('level=?'); params.push(level); }
      if (from) { where.push('ts>=?'); params.push(Number(from)); }
      if (to) { where.push('ts<=?'); params.push(Number(to)); }
      if (q) {
        if (table==='app_logs') { where.push('(message LIKE ? OR category LIKE ?)'); params.push(`%${q}%`,`%${q}%`); }
        else if (table==='audit_logs') { where.push('(action LIKE ? OR username LIKE ? OR details LIKE ? OR category LIKE ?)'); params.push(`%${q}%`,`%${q}%`,`%${q}%`,`%${q}%`); }
        else { where.push('(username LIKE ? OR reason LIKE ? OR ip LIKE ?)'); params.push(`%${q}%`,`%${q}%`,`%${q}%`); }
      }
      const sql = `SELECT ${cols} FROM ${table} ${where.length?'WHERE '+where.join(' AND '):''} ORDER BY ts DESC LIMIT ? OFFSET ?`;
      params.push(limit, offset);
      return this.raw.prepare(sql).all(...params).map(r=>{ if(r.details){try{r.details=JSON.parse(r.details)}catch(_){}} if(r.meta){try{r.meta=JSON.parse(r.meta)}catch(_){}} return r; });
    }
    let arr = type==='audit'||type==='config'?this.json.audit_logs: type==='auth'?this.json.auth_logs: this.json.app_logs;
    arr = [...arr].sort((a,b)=>b.ts-a.ts);
    if (type==='config') arr = arr.filter(x=>['configuration','config','coin','fee'].some(k=>String(x.category||'').includes(k)||String(x.action||'').includes(k)));
    if (category) arr = arr.filter(x=> String(x.category||'').toLowerCase().includes(String(category).toLowerCase()) || String(x.action||'').toLowerCase().includes(String(category).toLowerCase()));
    if (level && type==='app') arr = arr.filter(x=>x.level===level);
    if (from) arr = arr.filter(x=>x.ts>=Number(from));
    if (to) arr = arr.filter(x=>x.ts<=Number(to));
    if (q) { const qq=String(q).toLowerCase(); arr = arr.filter(x=>JSON.stringify(x).toLowerCase().includes(qq)); }
    return arr.slice(offset, offset+limit);
  }
  clearLogs({type='app', category}={}) {
    if (this.driver === 'sqlite') {
      if (type==='audit' || type==='config') this.raw.prepare("DELETE FROM audit_logs" + (type==='config'?" WHERE category='configuration' OR action LIKE 'update_settings%' OR action LIKE '%coin%' OR action LIKE '%fee%'":"")).run();
      else if (type==='auth') this.raw.prepare('DELETE FROM auth_logs').run();
      else if (category) this.raw.prepare('DELETE FROM app_logs WHERE category=?').run(category);
      else this.raw.prepare('DELETE FROM app_logs').run();
    } else {
      if (type==='audit') this.json.audit_logs=[];
      else if (type==='config') this.json.audit_logs=this.json.audit_logs.filter(x=>!['configuration','config','coin','fee'].some(k=>String(x.category||'').includes(k)||String(x.action||'').includes(k)));
      else if (type==='auth') this.json.auth_logs=[];
      else if (category) this.json.app_logs=this.json.app_logs.filter(x=>x.category!==category);
      else this.json.app_logs=[];
    }
  }

  getAdminStats() {
    if (this.driver === 'sqlite') {
      const coins = this.raw.prepare('SELECT COUNT(*) c FROM coins').get().c;
      const users = this.raw.prepare('SELECT COUNT(*) c FROM admin_users').get().c;
      const audits = this.raw.prepare('SELECT COUNT(*) c FROM audit_logs').get().c;
      const auths = this.raw.prepare('SELECT COUNT(*) c FROM auth_logs').get().c;
      const appLogs = this.raw.prepare('SELECT COUNT(*) c FROM app_logs').get().c;
      const recentAudits = this.raw.prepare('SELECT * FROM audit_logs ORDER BY ts DESC LIMIT 10').all().map(r=>{try{r.details=JSON.parse(r.details)}catch(_){} return r;});
      const lastActivity = this.raw.prepare('SELECT MAX(ts) ts FROM audit_logs').get().ts;
      return {coins, users, audits, auths, appLogs, recentAudits, lastActivity};
    }
    return {
      coins: this.json.coins.length, users: this.json.admin_users.length, audits: this.json.audit_logs.length,
      auths: this.json.auth_logs.length, appLogs: this.json.app_logs.length,
      recentAudits: [...this.json.audit_logs].sort((a,b)=>b.ts-a.ts).slice(0,10),
      lastActivity: this.json.audit_logs.length ? Math.max(...this.json.audit_logs.map(x=>x.ts)) : null,
    };
  }
}

module.exports = {AdminStore};
