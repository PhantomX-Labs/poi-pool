'use strict';

const net = require('net');
const tls = require('tls');
const fs = require('fs');
const crypto = require('crypto');
const EventEmitter = require('events');
const logger = require('./logger');
const rpc = require('./rpc');
const db = require('./db');
const block = require('./block');
const algo = require('../algorithm/phr-256-yp/adapter');
const {state} = require('./state');

const TWO_256 = 1n << 256n;
const MAX_TARGET = TWO_256 - 1n;
// phantomx divides the stratum difficulty by 65536 a second time in
// cpu-miner.c:stratum_gen_work() before converting it to a 256-bit target.
const STRATUM_SCALE = 65536;
const MIN_STRATUM_DIFF = 1 / 16384;

function stratumDifficulty(diff) {
  return Math.max(Number(diff) / STRATUM_SCALE, MIN_STRATUM_DIFF);
}

// Mirrors phantomx util.c:diff_to_target() with the difficulty actually used
// by the miner (stratum difficulty / 65536). Using a 2^64 target here made
// every valid miner share fail the pool-side check.
function shareLimit(diff) {
  let d = stratumDifficulty(diff) / STRATUM_SCALE;
  if (!Number.isFinite(d) || d <= 0) d = 1;
  let k = 6;
  while (k > 0 && d > 1) { d /= 4294967296; k--; }
  const m = 4294901760 / d; // 0xFFFF0000
  let target = BigInt(Math.floor(m)) << BigInt(32 * k);
  if (target > MAX_TARGET) target = MAX_TARGET;
  return target;
}

class StratumServer extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.miners = new Set();
    this.jobs = new Map();
    this.currentJob = null;
    // Solo miners use per-miner jobs; this tracks the shared template tip so
    // stale detection works even when no shared (pool-payout) job exists.
    this.currentTemplate = null;
    // address -> scriptPubKey, resolved once via node RPC (validateaddress).
    this.soloScriptCache = new Map();
    this.jobSeq = 0;
    this.refreshing = false;
    this.lastTip = null;
    this.lastTemplateAt = 0;
    // Height of the tip the current jobs build on. Used to avoid submitting
    // block candidates that the node has already advanced past (they come back
    // as "inconclusive" and only clutter the rejected-block list).
    this.currentHeight = 0;
    this.submittingHeight = 0;
    this.templateErrorAt = 0;
    this.templateErrorMsg = '';
    this.extraNonceCounter = crypto.randomBytes(2).readUInt16BE(0);
    this.poolScriptHex = null;
    this.connectionsByIp = new Map();
    this.totalConnections = 0;
    this.accepted = 0; this.rejected = 0; this.stale = 0; this.blocksFound = 0;
    this.diffMemory = new Map();
    this.banned = new Map();
    this.coinId = 1;
    this.coinSymbol = 'PHX';
    this.forceNewJob = false;
    this._shareEvents = []; // {ts, work}
    this._lastStatsSampleAt = 0;
  }

  emitEvent(type, payload) {
    const evt = {type, ts: Date.now(), coinId: this.coinId, coinSymbol: this.coinSymbol, ...(payload || {})};
    try { this.emit('pool_event', evt); } catch (_) {}
    return evt;
  }

  getPrimaryCoin() {
    try {
      const rt = this.cfg._runtime;
      if (rt && rt.getActiveCoin) {
        const c = rt.getActiveCoin();
        if (c) return c;
      }
      if (rt && rt.getEnabledCoins) {
        const c = rt.getEnabledCoins()[0];
        if (c) return c;
      }
      if (rt && rt.getCoins) {
        const c = rt.getCoins()[0];
        if (c) return c;
      }
    } catch (_) {}
    return {id: this.coinId || 1, symbol: this.coinSymbol || 'PHX'};
  }

  syncCoinContext() {
    const c = this.getPrimaryCoin();
    if (c && c.id != null) this.coinId = Number(c.id) || 1;
    if (c && c.symbol) this.coinSymbol = String(c.symbol).toUpperCase();
    try { if (db && db.setPrimaryCoin) db.setPrimaryCoin({id: this.coinId, symbol: this.coinSymbol}); } catch (_) {}
    state.coin = {id: this.coinId, symbol: this.coinSymbol};
    return c;
  }

  computePoolHashrate() {
    const t = Date.now();
    const maxWin = 24 * 3600 * 1000;
    const cutoff = t - maxWin;
    if (this._shareEvents.length > 80000) this._shareEvents = this._shareEvents.slice(-40000);
    this._shareEvents = this._shareEvents.filter(e => e.ts >= cutoff);
    const calc = (winMs) => {
      const from = t - winMs;
      let w = 0, first = null;
      for (const e of this._shareEvents) {
        if (e.ts < from) continue;
        w += e.work;
        if (first == null || e.ts < first) first = e.ts;
      }
      if (w <= 0) return 0;
      const span = Math.max(60, Math.min(winMs / 1000, (t - (first || from)) / 1000));
      return span > 0 ? (w / span) : 0;
    };
    return {
      current: calc(5 * 60 * 1000),
      avg10m: calc(10 * 60 * 1000),
      avg24h: calc(24 * 3600 * 1000),
    };
  }

  async start() {
    const helperPath = this.cfg.algorithm.helper_path || undefined;
    const info = algo.init({path: helperPath, threads: this.cfg.algorithm.helper_threads || 2});
    logger.info('algo', 'PHR-256-YP helper: %s (threads=%d)', [info.helperPath, info.threads]);
    state.algorithmReady = algo.isReady();

    this.syncCoinContext();
    this.syncRuntimeConfig();

    if (!this.cfg.stratum || this.cfg.stratum.port == null) throw new Error('stratum.port is not configured');
    await this.listen();
    await this.refreshTemplate();
    this.refreshTimer = setInterval(() => this.refreshTemplate().catch(() => {}), 1000);
    this.cleanupTimer = setInterval(() => this.cleanup(), 60000);
    this.statsTimer = setInterval(() => { try { this.updatePoolStats(true); } catch (_) {} }, 10000);
    this.antiSybilTimer = setInterval(() => { this.refreshAntiSybilStatus().catch(() => {}); }, 15000);
    this.refreshAntiSybilStatus().catch(() => {});
    // Apply Admin Panel changes (active coin, RPC endpoints, fees) without a
    // process restart. The next refresh builds a fresh job from the new coin.
    const rt = this.cfg._runtime;
    if (rt && rt.onChange) {
      this._runtimeUnsub = rt.onChange(() => {
        try {
          this.syncRuntimeConfig();
          this.lastTip = null;
          this.refreshTemplate().catch(() => {});
        } catch (_) {}
      });
    }
    // initial sample
    setTimeout(() => { try { this.updatePoolStats(true); } catch (_) {} }, 2000);
  }

  stop() {
    if (this._runtimeUnsub) { try { this._runtimeUnsub(); } catch (_) {} this._runtimeUnsub = null; }
    clearInterval(this.refreshTimer);
    clearInterval(this.cleanupTimer);
    clearInterval(this.statsTimer);
    clearInterval(this.antiSybilTimer);
    if (this.server) try { this.server.close(); } catch (_) {}
    for (const m of this.miners) try { m.destroy('shutdown'); } catch (_) {}
    algo.stop();
  }

  listen() {
    return new Promise((resolve, reject) => {
      const onConn = (socket) => this.onConnection(socket);
      let server;
      if (this.cfg.stratum.tls) {
        try {
          const opts = {
            cert: fs.readFileSync(this.cfg.stratum.tls_cert),
            key: fs.readFileSync(this.cfg.stratum.tls_key),
            minVersion: 'TLSv1.2',
          };
          server = tls.createServer(opts, onConn);
        } catch (e) {
          return reject(new Error('TLS config error: ' + e.message));
        }
      } else {
        server = net.createServer(onConn);
      }
      server.on('error', reject);
      server.listen(this.cfg.stratum.port, this.cfg.stratum.host || '0.0.0.0', () => {
        this.server = server;
        state.stratum = {ok: true, host: this.cfg.stratum.host || '0.0.0.0', port: this.cfg.stratum.port};
        logger.info('stratum', 'Stratum listening on %s:%d', [state.stratum.host, state.stratum.port]);
        resolve();
      });
    });
  }

  cleanup() {
    const cutoff = Date.now() - 15 * 60 * 1000;
    for (const [k, v] of this.diffMemory) if (v.seen < cutoff) this.diffMemory.delete(k);
    for (const [ip, t] of this.banned) if (Date.now() - t > 10 * 60 * 1000) this.banned.delete(ip);
  }

  syncRuntimeConfig() {
    try {
      const rt = this.cfg._runtime;
      if (!rt) return;
      const active = rt.getActiveCoin ? rt.getActiveCoin() : null;
      if (active && active.id != null && Number(active.id) !== Number(this.coinId)) this.forceNewJob = true;
      if (active && active.symbol && String(active.symbol).toUpperCase() !== String(this.coinSymbol).toUpperCase()) this.forceNewJob = true;
      this.syncCoinContext();
      const primary = this.getPrimaryCoin();
      if (primary) {
        if (primary.pool_script_hex) this.cfg.mining = this.cfg.mining || {}, this.cfg.mining.pool_script_hex = primary.pool_script_hex;
        if (primary.min_payout != null) this.cfg.rewards = this.cfg.rewards || {}, this.cfg.rewards.minimum_payout = Number(primary.min_payout);
      }
      // Per-coin RPC connection (primary + optional backup/failover endpoint).
      if (rt.getNetworkConfig) this.cfg.network = rt.getNetworkConfig(primary);
      const s = rt.getSettings ? rt.getSettings() : {};
      if (s.global_pool_fee != null || primary) {
        this.cfg.rewards = this.cfg.rewards || {};
        this.cfg.rewards.pool_fee = rt.getEffectiveFee ? rt.getEffectiveFee(primary ? primary.id : null) : Number(s.global_pool_fee);
      }
    } catch (_) {}
  }

  getPoolScriptHex() {
    this.syncRuntimeConfig();
    if (this.cfg.mining && this.cfg.mining.pool_script_hex) return this.cfg.mining.pool_script_hex;
    if (this.cfg.rewards && this.cfg.rewards.pool_script_hex) return this.cfg.rewards.pool_script_hex;
    try {
      const rt = this.cfg._runtime;
      if (rt && rt.getActiveCoin) {
        const c = rt.getActiveCoin();
        if (c && c.pool_script_hex) return c.pool_script_hex;
      }
    } catch (_) {}
    return null;
  }

  // Resolve a miner-supplied payout address to its scriptPubKey using the
  // node RPC. Credentials stay in the server config; the miner never sees them.
  async resolveSoloScript(address) {
    const cached = this.soloScriptCache.get(address);
    if (cached) return cached;
    let info = null;
    try {
      // Named params keep address validation compatible with PhantomX Core's
      // request parser. Solo mining itself stays disabled on production nodes.
      info = await rpc.callRpcAsync(this.cfg, 'validateaddress', {address});
    } catch (_) {
      // Some nodes only expose getaddressinfo.
      try { info = await rpc.callRpcAsync(this.cfg, 'getaddressinfo', {address}); } catch (_) {}
    }
    const script = info && info.scriptPubKey;
    if (!info || info.isvalid === false || typeof script !== 'string' ||
        script.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(script)) {
      throw new Error('Payout address is not valid on this node: ' + address);
    }
    const normalized = script.toLowerCase();
    if (this.soloScriptCache.size > 1000) this.soloScriptCache.clear();
    this.soloScriptCache.set(address, normalized);
    return normalized;
  }

  // Build a private job for a solo miner. The only difference from a shared
  // job is the coinbase output script: it pays the miner's address instead of
  // the pool. No coinbase tag is added for solo work.
  buildSoloJob(template, scriptHex) {
    const job = block.buildJob(template, scriptHex, 8, '');
    job.id = String(++this.jobSeq);
    job.solo = true;
    return job;
  }

  getEffectiveFee() {
    try {
      const rt = this.cfg._runtime;
      if (rt && rt.getEffectiveFee) {
        const primary = rt.getActiveCoin ? rt.getActiveCoin() : null;
        return rt.getEffectiveFee(primary ? primary.id : null);
      }
    } catch (_) {}
    return (this.cfg.rewards && this.cfg.rewards.pool_fee) != null ? Number(this.cfg.rewards.pool_fee) : 1.0;
  }

  // The daemon may be PhantomX (read-only RPC, pool-authorized production)
  // even when the base YAML has no protocol field. Use the same detection as
  // the public status payload so the pool never calls PoW-only RPC methods.
  isPhantomXProtocol() {
    const direct = String((this.cfg.network && (this.cfg.network.protocol || this.cfg.network.rpc_type)) || '').toLowerCase();
    if (direct === 'phantomx' || direct === 'phx') return true;
    try {
      const rt = this.cfg._runtime;
      const coin = (rt && rt.getActiveCoin && rt.getActiveCoin()) || this.cfg._activeCoin;
      const dc = (coin && coin.daemon_config) || {};
      const proto = String(dc.rpc_protocol || dc.protocol || '').toLowerCase();
      return proto === 'phantomx' || proto === 'phx';
    } catch (_) { return false; }
  }

  rpcProbeState(ts, probes) {
    const okProbes = probes.filter((p) => p && p.ok);
    const errors = probes.filter((p) => p && !p.ok && p.error).map((p) => p.error);
    const last = this.cfg._lastRpcEndpoint;
    return {
      // A failed PhantomX poll must never be reported as a healthy node. The
      // pool publishes this object through /api/status, so it is the operator's
      // primary signal that the daemon is actually responding.
      ok: okProbes.length > 0,
      lastError: okProbes.length ? null : (errors[0] || 'No PhantomX RPC endpoint responded'),
      lastOkAt: okProbes.length ? ts : ((state.rpc && state.rpc.lastOkAt) || null),
      endpoint: last && last.url ? last.url : null,
      endpointLabel: last && last.label ? last.label : null,
      success_count: okProbes.length,
      failure_count: errors.length,
    };
  }

  rpcOkState(ts) {
    return this.rpcProbeState(ts, [{ok: true}]);
  }

  async rpcProbe(method, params) {
    try {
      return {ok: true, value: await rpc.callRpcAsync(this.cfg, method, params)};
    } catch (e) {
      return {ok: false, value: null, error: e && e.message ? e.message : String(e)};
    }
  }

  async refreshTemplate() {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      this.syncRuntimeConfig();
      // PhantomX sync mode: blockchain RPC is available, but Stratum mining RPC
      // (getblocktemplate/submitblock/validateaddress) is not finalized in the node.
      // Keep pool state synchronized with chain height/tip without changing blockchain code.
      if (this.isPhantomXProtocol()) {
        // Keep each failure visible. Swallowing every error and then reporting
        // ok=true made /api/status claim the daemon was connected while the
        // configured endpoint was refusing connections.
        const [infoProbe, bestProbe, countProbe, miningProbe, netinfoProbe, finalityProbe, checkpointProbe] = await Promise.all([
          this.rpcProbe('getblockchaininfo', {}),
          this.rpcProbe('getbestblockhash', {}),
          this.rpcProbe('getblockcount', {}),
          this.rpcProbe('getmininginfo', {}),
          this.rpcProbe('getnetworkinfo', {}),
          this.rpcProbe('getfinalityinfo', {}),
          this.rpcProbe('getcheckpointstatus', {}),
        ]);
        const info = infoProbe.value;
        const best = bestProbe.value;
        const count = countProbe.value;
        const mining = miningProbe.value;
        const netinfo = netinfoProbe.value;
        const finality = finalityProbe.value;
        const checkpoint = checkpointProbe.value;
        const nowTs = Date.now();
        const unwrap = (v, keys=[]) => (v && typeof v === 'object' && !Array.isArray(v)) ? (keys.map(k=>v[k]).find(x=>x!=null) ?? (Object.values(v).length===1?Object.values(v)[0]:v)) : v;
        const numOrNull = (v) => (v == null || v === '' ? null : Number(v));
        const tipHash = String(unwrap(best, ['best_block_hash','bestblockhash','blockhash','hash']) || unwrap(info, ['best_block_hash','bestblockhash','blockhash']) || '') || null;
        const heightRaw = unwrap(count, ['block_count','count','height']);
        const heightRaw2 = heightRaw != null ? heightRaw : unwrap(info, ['chain_height','blocks','height']);
        const height = heightRaw2 != null && heightRaw2 !== '' ? Number(heightRaw2) : null;
        if (tipHash) this.lastTip = tipHash;
        if (Number.isFinite(height)) this.currentHeight = height;
        // PhantomX Core parses named parameters only. Positional arrays are
        // accepted but ignored, so [{height}] silently returned height 0.
        const rewardProbe = Number.isFinite(height)
          ? await this.rpcProbe('getblockreward', {height})
          : {ok: false, value: null, error: 'chain height unavailable'};
        const reward = rewardProbe.value;
        const poiRewardAtoms = reward ? numOrNull(unwrap(reward, ['poi_atoms'])) : null;
        const verifierRewardAtoms = reward ? numOrNull(unwrap(reward, ['verifier_atoms'])) : null;
        const blockRewardAtoms = poiRewardAtoms != null && verifierRewardAtoms != null
          ? poiRewardAtoms + verifierRewardAtoms
          : null;
        state.rpc = this.rpcProbeState(nowTs, [
          infoProbe, bestProbe, countProbe, miningProbe, netinfoProbe, finalityProbe, checkpointProbe, rewardProbe,
        ]);
        state.coin = {id: (this.cfg._activeCoin && this.cfg._activeCoin.id) || 1, symbol: (this.cfg._activeCoin && this.cfg._activeCoin.symbol) || 'PHX', name: (this.cfg._activeCoin && this.cfg._activeCoin.name) || 'PhantomX'};
        state.network = {
          ...(state.network || {}),
          height: Number.isFinite(height) ? height : (state.network && state.network.height),
          tipHash: tipHash || (state.network && state.network.tipHash),
          network: (info && (info.network || info.chain)) || (mining && mining.chain) || (state.network && state.network.network) || null,
          synced: state.rpc.ok && Number.isFinite(height),
          miningRpc: 'unavailable',
          algorithm: (mining && (mining.algorithm || mining.pow_algorithm)) || 'poi',
          poi: mining ? String(mining.poi).toLowerCase() !== 'false' : true,
          pow: mining ? String(mining.pow).toLowerCase() === 'true' : false,
          connections: netinfo != null ? numOrNull(unwrap(netinfo, ['connections', 'peer_count', 'ready_peer_count'])) : null,
          subversion: netinfo ? unwrap(netinfo, ['subversion']) : null,
          daemon_version: netinfo ? unwrap(netinfo, ['version']) : null,
          blocktime: info != null ? numOrNull(unwrap(info, ['blocktime'])) : null,
          block_reward_atoms: blockRewardAtoms,
          poi_reward_atoms: poiRewardAtoms,
          verifier_reward_atoms: verifierRewardAtoms,
          finality_status: finality ? unwrap(finality, ['finality_status']) : null,
          finalized_height: finality != null ? numOrNull(unwrap(finality, ['finalized_height'])) : null,
          checkpoint_enabled: checkpoint != null
            ? String(unwrap(checkpoint, ['enabled'])).toLowerCase() === 'true' : null,
          checkpoint_state: checkpoint ? unwrap(checkpoint, ['state']) : null,
          checkpoint_resync_required: checkpoint != null
            ? String(unwrap(checkpoint, ['resync_required'])).toLowerCase() === 'true' : null,
        };
        if (state.rpc.ok && !this._warnedPhantomxMining) {
          this._warnedPhantomxMining = true;
          logger.warn('pool', 'PhantomX node connected; Stratum getblocktemplate/submitblock RPC is not available in blockchain yet. Pool is synced in monitor mode.');
        }
        this.refreshing = false;
        return;
      }
      const _tip = await rpc.callRpcAsync(this.cfg, 'getbestblockhash', []);
      const tip = (typeof _tip === 'string') ? _tip : (_tip && (_tip.best_block_hash || _tip.bestblockhash || _tip.hash)) || _tip;
      const nowTs = Date.now();
      if (tip === this.lastTip && this.currentTemplate && nowTs - this.lastTemplateAt < 30000 && !this.forceNewJob) {
        state.rpc = this.rpcOkState(nowTs);
        this.refreshing = false; return;
      }
      let tpl;
      try {
        tpl = await rpc.callRpcAsync(this.cfg, 'getblocktemplate', [{rules: ['segwit']}]);
      } catch (e) {
        tpl = await rpc.callRpcAsync(this.cfg, 'getblocktemplate', []);
      }
      const poolScript = this.getPoolScriptHex();
      if (tpl.previousblockhash !== tip) { this.refreshing = false; return; }
      const bitsNum = typeof tpl.bits === 'string' ? parseInt(tpl.bits, 16) : tpl.bits;
      const bitsHex = (bitsNum >>> 0).toString(16).padStart(8, '0');
      const targetHex = tpl.target
        ? BigInt('0x' + tpl.target).toString(16).padStart(64, '0')
        : block.compactToTarget(bitsNum).toString(16).padStart(64, '0');
      const newBlock = this.forceNewJob || !this.currentTemplate ||
        this.currentTemplate.height !== tpl.height ||
        this.currentTemplate.prevHash !== tpl.previousblockhash;
      this.lastTip = tip; this.lastTemplateAt = nowTs;
      this.currentHeight = tpl.height;
      this.currentTemplate = {height: tpl.height, prevHash: tpl.previousblockhash, bits: bitsNum, targetHex, tpl};

      // The shared job is only used by prop miners. Solo miners get a private
      // job paying their own address, so pool_script_hex is not required for
      // them (a solo-only pool works with no pool payout address configured).
      let job = null;
      if (poolScript) {
        job = block.buildJob(tpl, poolScript, 8, this.cfg.mining && this.cfg.mining.coinbase_tag || '/PhantomXPool/');
        job.id = String(++this.jobSeq);
        this.jobs.set(job.id, job);
        this.currentJob = job;
      } else {
        this.currentJob = null;
        if (!this._warnedNoPoolScript) {
          this._warnedNoPoolScript = true;
          logger.warn('pool', 'No pool_script_hex configured: shared pool jobs disabled, solo miners only.');
        }
      }
      this.forceNewJob = false;
      for (const [id, j] of this.jobs) {
        if (j.height < tpl.height || nowTs - j.created > 10 * 60 * 1000 || Number(id) < this.jobSeq - 30) this.jobs.delete(id);
      }
      // Rebuild each solo miner's private job for the new tip.
      for (const m of this.miners) {
        if (m.rewardType !== 'solo' || !m.soloScript) continue;
        try { m.soloJob = this.buildSoloJob(tpl, m.soloScript); }
        catch (e) { logger.warn('solo', 'Failed to build solo job for %s: %s', [m.address, e.message]); }
      }
      state.rpc = this.rpcOkState(nowTs);
      state.algorithmReady = algo.isReady();
      state.currentJob = job ? {id: job.id, height: job.height, prevHash: job.prevHash, bits: job.bitsHex, time: job.time} : null;
      const networkDifficulty = tpl.difficulty != null ? Number(tpl.difficulty)
        : (bitsHex ? block.bitsToDifficulty(bitsHex) : null);
      state.network = {
        height: tpl.height,
        target: targetHex,
        prevhash: tpl.previousblockhash,
        bits: bitsHex,
        difficulty: networkDifficulty != null && Number.isFinite(networkDifficulty)
          ? networkDifficulty : state.network.difficulty,
      };
      state.coin = {id: this.coinId, symbol: this.coinSymbol};
      if (newBlock) {
        logger.info('pool', 'New job height=%d target=%s fee=%s%% coin=%s', [tpl.height, targetHex, this.getEffectiveFee(), this.coinSymbol]);
        this.emitEvent('new_block_template', {height: tpl.height, prevHash: tpl.previousblockhash});
      }
      for (const m of this.miners) m.sendJob(newBlock);
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      if (msg !== this.templateErrorMsg || Date.now() - this.templateErrorAt > 30000) {
        this.templateErrorMsg = msg; this.templateErrorAt = Date.now();
        logger.error('rpc', 'Template refresh failed: %s', [msg]);
      }
      state.rpc = {ok: false, lastError: msg, lastOkAt: state.rpc.lastOkAt, endpoint: state.rpc.endpoint || null, endpointLabel: state.rpc.endpointLabel || null};
    } finally {
      this.refreshing = false;
    }
  }

  async refreshAntiSybilStatus() {
    try {
      const result = await rpc.callRpcAsync(this.cfg, 'getantisibylstatus', {});
      const enabled = !!(result && (result.enabled === 'true' || result.enabled === true));
      const records = result && result.records != null ? Number(result.records) : 0;
      state.antiSybil = {
        ok: true,
        enabled,
        records: Number.isFinite(records) ? records : 0,
        status: result && result.status ? String(result.status) : 'ok',
        lastError: null,
        lastOkAt: Date.now(),
        raw: result && typeof result === 'object' ? result : null,
      };
    } catch (e) {
      state.antiSybil = {
        ok: false,
        enabled: !!(state.antiSybil && state.antiSybil.enabled),
        records: state.antiSybil ? (state.antiSybil.records || 0) : 0,
        lastError: e && e.message ? e.message : String(e),
        lastOkAt: state.antiSybil ? state.antiSybil.lastOkAt : null,
      };
    }
  }

  onConnection(socket) {
    const ip = (socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (!ip) return socket.destroy();
    const perIp = this.connectionsByIp.get(ip) || 0;
    if (this.totalConnections >= (this.cfg.mining.max_connections || 2000)) return socket.destroy();
    if (perIp >= (this.cfg.mining.max_connections_per_ip || 100)) return socket.destroy();
    this.connectionsByIp.set(ip, perIp + 1);
    this.totalConnections++;

    const en1 = Buffer.alloc(4);
    en1.writeUInt16BE(this.extraNonceCounter = (this.extraNonceCounter + 1) & 0xffff, 0);
    crypto.randomBytes(2).copy(en1, 2);
    const miner = this.createMiner(socket, ip, en1);
    this.miners.add(miner);

    socket.setEncoding('utf8');
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30000);

    const loginTimeout = setTimeout(() => {
      if (!miner.authorized) miner.destroy('login timeout');
    }, (this.cfg.mining.login_timeout_sec || 20) * 1000);

    let buffer = '';
    socket.on('data', (data) => {
      buffer += data;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (line) miner.onLine(line);
      }
      if (buffer.length > 16384) miner.destroy('oversized line');
    });
    socket.on('error', () => miner.destroy('socket error'));
    socket.on('close', () => {
      clearTimeout(loginTimeout);
      this.miners.delete(miner);
      this.connectionsByIp.set(ip, Math.max(0, (this.connectionsByIp.get(ip) || 1) - 1));
      this.totalConnections = Math.max(0, this.totalConnections - 1);
      if (miner.address) {
        logger.info('stratum', 'Miner disconnected %s@%s', [miner.workerName ? miner.address + '.' + miner.workerName : miner.address, ip]);
        this.emitEvent('miner_disconnected', {address: miner.address, worker: miner.workerName});
        this.updatePoolStats();
      }
    });

    miner.cleanupLoginTimer = () => clearTimeout(loginTimeout);
  }

  createMiner(socket, ip, extraNonce1) {
    const srv = this;
    const m = this.cfg.mining || {};
    const miner = {
      socket, ip, extraNonce1,
      id: crypto.randomBytes(8).toString('hex'),
      authorized: false, subscribed: false,
      address: null, workerName: null, rewardType: 'prop',
      diff: Math.min(Math.max(m.default_difficulty || 256, m.min_difficulty || 1), m.max_difficulty || 1000000),
      sent: new Map(),
      sendSeq: 0,
      shareTimes: [],
      lastRetarget: Date.now(),
      seenNonces: new Map(),
      destroy(reason) {
        if (miner.dead) return; miner.dead = true;
        if (miner.cleanupLoginTimer) miner.cleanupLoginTimer();
        try { socket.destroy(); } catch (_) {}
      },
      send(obj) {
        if (miner.dead || !socket.writable) return;
        try { socket.write(JSON.stringify(obj) + '\n'); } catch (_) {}
      },
      reply(id, result, error) {
        miner.send({id, result, error: error ? [error.code || 20, error.message, null] : null});
      },
      sendJob(clean) {
        if (!miner.authorized) return;
        // Solo miners get their private job (coinbase pays their address).
        const job = miner.rewardType === 'solo' ? miner.soloJob : srv.currentJob;
        if (!job) return;
        miner.sendSeq++;
        const jid = job.id + '.' + miner.sendSeq;
        miner.sent.set(jid, {job, diff: miner.diff, nonces: new Set()});
        while (miner.sent.size > 40) miner.sent.delete(miner.sent.keys().next().value);
        const stratumDiff = stratumDifficulty(miner.diff);
        miner.send({id: null, method: 'mining.set_difficulty', params: [stratumDiff]});
        miner.send({id: null, method: 'mining.notify', params: block.notifyParams(job, jid, !!clean)});
      },
      onLine(line) {
        let msg;
        try { msg = JSON.parse(line); } catch (_) { return miner.destroy('bad json'); }
        if (!msg || typeof msg !== 'object') return;
        switch (msg.method) {
          case 'mining.subscribe': return srv.onSubscribe(miner, msg);
          case 'mining.authorize': return srv.onAuthorize(miner, msg);
          case 'mining.submit': return srv.onSubmit(miner, msg);
          case 'mining.extranonce.subscribe': return miner.reply(msg.id, true);
          default: return miner.reply(msg.id, msg.method === 'mining.configure' ? {} : true);
        }
      }
    };
    return miner;
  }

  onSubscribe(miner, msg) {
    miner.subscribed = true;
    miner.reply(msg.id, [[['mining.set_difficulty', 'sd' + miner.id], ['mining.notify', 'nt' + miner.id]], miner.extraNonce1.toString('hex'), 4]);
  }

  parseLogin(user, pass) {
    if (typeof user !== 'string' || !user.length) return {error: 'Invalid login'};
    let rewardType = 'prop';
    let rest = user;
    if (rest.startsWith('solo:')) { rewardType = 'solo'; rest = rest.slice(5); }
    else if (rest.startsWith('prop:')) { rewardType = 'prop'; rest = rest.slice(5); }
    let worker = null;
    const sep = rest.search(/[.+]/);
    let address = rest;
    if (sep !== -1) { worker = rest.slice(sep + 1).slice(0, 32) || null; address = rest.slice(0, sep); }
    if (!worker && typeof pass === 'string' && pass !== 'x' && pass) worker = pass.slice(0, 32);
    if (!/^[A-Za-z0-9]{20,64}$/.test(address)) return {error: 'Invalid address format'};
    return {address, workerName: worker, rewardType};
  }

  async onAuthorize(miner, msg) {
    const p = msg.params || [];
    const parsed = this.parseLogin(p[0], p[1]);
    if (parsed.error) {
      miner.reply(msg.id, null, {code: 24, message: parsed.error});
      return setTimeout(() => miner.destroy('unauthorized'), 50);
    }
    if (parsed.rewardType === 'solo' && !(this.cfg.mining && this.cfg.mining.solo_enabled !== false)) {
      miner.reply(msg.id, null, {code: 24, message: 'Solo mining is disabled on this pool'});
      return setTimeout(() => miner.destroy('solo disabled'), 50);
    }
    if (!this.currentTemplate) {
      miner.reply(msg.id, null, {code: 20, message: 'Pool starting (no template yet)'});
      return setTimeout(() => miner.destroy('no job'), 50);
    }
    miner.address = parsed.address;
    miner.workerName = parsed.workerName;
    miner.rewardType = parsed.rewardType;
    if (parsed.rewardType === 'solo') {
      try {
        miner.soloScript = await this.resolveSoloScript(parsed.address);
        const tpl = this.currentTemplate;
        if (!tpl || !tpl.tpl) throw new Error('template changed during login');
        miner.soloJob = this.buildSoloJob(tpl.tpl, miner.soloScript);
      } catch (e) {
        miner.reply(msg.id, null, {code: 24, message: 'Solo setup failed: ' + e.message});
        return setTimeout(() => miner.destroy('solo setup failed'), 50);
      }
    }
    if (miner.dead) return;
    miner.authorized = true;
    if (miner.cleanupLoginTimer) miner.cleanupLoginTimer();
    logger.info('stratum', 'Authorized %s worker=%s type=%s ip=%s coin=%s', [miner.address, miner.workerName, miner.rewardType, miner.ip, this.coinSymbol]);
    miner.reply(msg.id, true);
    miner.sendJob(true);
    this.emitEvent('miner_connected', {address: miner.address, worker: miner.workerName, rewardType: miner.rewardType});
    this.updatePoolStats();
  }

  rejectShare(miner, msg, reason, count = true) {
    if (count) {
      this.rejected++;
      try {
        db.recordShare({coinId: this.coinId, coinSymbol: this.coinSymbol, address: miner.address, worker: miner.workerName, difficulty: miner.diff, valid: false, stale: false, rewardType: miner.rewardType});
      } catch (_) {}
      this.emitEvent('share_rejected', {address: miner.address, worker: miner.workerName, reason});
    }
    miner.reply(msg && msg.id, null, {code: 23, message: reason});
  }

  async onSubmit(miner, msg) {
    if (!miner.authorized) return miner.reply(msg.id, null, {code: 24, message: 'Unauthorized'});
    const params = msg.params || [];
    const jobId = String(params[1] || '');
    const sent = miner.sent.get(jobId);
    if (!sent || !this.currentTemplate || sent.job.height !== this.currentTemplate.height || sent.job.prevHash !== this.currentTemplate.prevHash) {
      this.stale++;
      try {
        db.recordShare({coinId: this.coinId, coinSymbol: this.coinSymbol, address: miner.address, worker: miner.workerName, difficulty: sent ? sent.diff : miner.diff, valid: false, stale: true, rewardType: miner.rewardType});
      } catch (_) {}
      this.emitEvent('share_stale', {address: miner.address, worker: miner.workerName});
      return miner.reply(msg.id, null, {code: 21, message: 'Job not found / stale'});
    }
    const job = sent.job;
    const en2 = String(params[2] || '').toLowerCase();
    const ntimeHex = String(params[3] || '').toLowerCase();
    const nonceHex = String(params[4] || '').toLowerCase();
    if (en2.length !== 8 || !/^[0-9a-f]+$/.test(en2)) return this.rejectShare(miner, msg, 'Invalid extranonce2', false);
    if (!/^[0-9a-f]{8}$/.test(ntimeHex) || !/^[0-9a-f]{8}$/.test(nonceHex)) return this.rejectShare(miner, msg, 'Invalid ntime/nonce', false);
    const ntime = parseInt(ntimeHex, 16);
    const nonce = parseInt(nonceHex, 16);
    const key = en2 + ntimeHex + nonceHex;
    if (sent.nonces.has(key)) return miner.reply(msg.id, null, {code: 22, message: 'Duplicate'});

    const cb = block.coinbaseFor(job, Buffer.concat([miner.extraNonce1, Buffer.from(en2, 'hex')]));
    const merkle = block.merkleRootFromBranches(cb.txid, job.branches);
    const header = block.buildHeader({version: job.version, prevHashInternal: job.prevInternal, merkleRootInternal: merkle, ntime, bits: job.bits, nonce});

    let hashHex;
    try {
      hashHex = await algo.calculateHash(header);
    } catch (e) {
      return miner.reply(msg.id, null, {code: 20, message: 'Hash error: ' + e.message});
    }
    const hashInt = BigInt('0x' + hashHex);
    const limit = shareLimit(sent.diff);
    if (hashInt > limit) return this.rejectShare(miner, msg, 'Low difficulty share', true);

    sent.nonces.add(key);
    const isBlock = hashInt <= job.target;
    this.accepted++;
    const weight = sent.diff;
    try {
      db.recordShare({coinId: this.coinId, coinSymbol: this.coinSymbol, address: miner.address, worker: miner.workerName, difficulty: sent.diff, weight, valid: true, stale: false, height: job.height, blockCandidate: isBlock, rewardType: miner.rewardType});
    } catch (_) {}
    this._shareEvents.push({ts: Date.now(), work: weight});
    miner.reply(msg.id, true);
    this.emitEvent('share_accepted', {address: miner.address, worker: miner.workerName, difficulty: sent.diff, blockCandidate: isBlock});
    this.updatePoolStats();
    this.retarget(miner);

    if (isBlock) {
      await this.submitBlock(job, header, cb.tx, hashHex, miner);
    }
  }

  retarget(miner) {
    const m = this.cfg.mining || {};
    if (!m.vardiff) return;
    const nowTs = Date.now();
    miner.shareTimes.push(nowTs);
    if (miner.shareTimes.length > 30) miner.shareTimes.shift();
    if (nowTs - miner.lastRetarget < (m.retarget_time || 60) * 1000 || miner.shareTimes.length < 4) return;
    miner.lastRetarget = nowTs;
    const span = (miner.shareTimes[miner.shareTimes.length - 1] - miner.shareTimes[0]) / 1000 / (miner.shareTimes.length - 1);
    const target = m.target_share_time || 15;
    let ratio = target / (span || 0.1);
    if (Math.abs(1 - ratio) * 100 < (m.variance_percent || 30)) return;
    let nd = miner.diff * ratio;
    const jump = (m.max_jump_percent || 100) / 100;
    nd = Math.min(Math.max(nd, miner.diff * (1 - jump / (1 + jump))), miner.diff * (1 + jump));
    nd = Math.round(Math.min(Math.max(nd, m.min_difficulty || 1), m.max_difficulty || 1000000));
    if (nd !== miner.diff) {
      miner.diff = nd;
      miner.shareTimes.length = 0;
      miner.sendJob(false);
      this.emitEvent('worker_retarget', {address: miner.address, worker: miner.workerName, difficulty: nd});
    }
  }

  async submitBlock(job, header, coinbaseTx, powHashHex, miner) {
    // The share itself is already recorded as accepted. Only one block can win
    // at a given height, so skip candidates that are stale or whose predecessor
    // is still being submitted. Those would only produce "inconclusive" noise.
    if (job.height < this.currentHeight || this.submittingHeight === job.height) return;
    this.submittingHeight = job.height;
    try {
      logger.info('pool', 'BLOCK CANDIDATE height=%d by %s worker=%s coin=%s', [job.height, miner.address, miner.workerName || '-', this.coinSymbol]);
      const blockHex = block.serializeBlock(job, header, coinbaseTx);
      let result;
      try {
        result = await rpc.callRpcAsync(this.cfg, 'submitblock', [blockHex]);
      } catch (e) {
        logger.error('pool', 'submitblock error: %s (block construction may need to be adjusted for PhantomX consensus)', [e.message]);
        try { db.recordBlock({coinId: this.coinId, coinSymbol: this.coinSymbol, height: job.height, hash: null, powHash: powHashHex, address: miner.address, worker: miner.workerName, status: 'submit_error:' + e.message}); } catch (_) {}
        this.emitEvent('block_submit_error', {height: job.height, error: e.message});
        return;
      }
      if (result === null || result === undefined) {
        this.currentHeight = job.height + 1;
        this.blocksFound++;
        // PhantomX block hashes use HashPHR (not double SHA256), so ask the
        // same native helper that verifies shares for the canonical hash.
        let blockHash;
        try {
          blockHash = await algo.calculateHash(header);
        } catch (e) {
          blockHash = block.reverse(block.sha256d(header)).toString('hex');
          logger.warn('pool', 'PHX block hash failed, using sha256d fallback: %s', [e.message]);
        }
        logger.info('pool', 'BLOCK ACCEPTED height=%d hash=%s', [job.height, blockHash]);
        try { db.recordBlock({coinId: this.coinId, coinSymbol: this.coinSymbol, height: job.height, hash: blockHash, powHash: powHashHex, address: miner.address, worker: miner.workerName, status: 'accepted'}); } catch (_) {}
        let reward = null;
        let confirmations = 0;
        try {
          const info = await rpc.callRpcAsync(this.cfg, 'getblock', [blockHash, 2]);
          reward = block.rewardFromVerboseBlock(info);
          confirmations = Number(info && info.confirmations) || 0;
          if (reward != null) db.updateBlockChainData(this.coinId, blockHash, reward, confirmations);
        } catch (e) {
          logger.warn('pool', 'Could not load reward for accepted block %s: %s', [blockHash, e.message]);
        }
        state.lastBlock = {
          height: job.height, hash: blockHash, powHash: powHashHex, ts: Date.now(),
          coinId: this.coinId, coinSymbol: this.coinSymbol,
          address: miner.address, worker: miner.workerName, status: 'accepted',
          reward, confirmations,
        };
        this.emitEvent('block_accepted', {height: job.height, hash: blockHash, address: miner.address, worker: miner.workerName, reward, confirmations});
        setTimeout(() => this.refreshTemplate().catch(() => {}), 100);
      } else {
        logger.warn('pool', 'Block rejected by node: %j', [result]);
        try { db.recordBlock({coinId: this.coinId, coinSymbol: this.coinSymbol, height: job.height, hash: null, powHash: powHashHex, address: miner.address, worker: miner.workerName, status: 'rejected:' + String(result)}); } catch (_) {}
        this.emitEvent('block_rejected', {height: job.height, reason: String(result)});
      }
      this.updatePoolStats(true);
    } finally {
      if (this.submittingHeight === job.height) this.submittingHeight = 0;
    }
  }

  updatePoolStats(forceSample = false) {
    let ov;
    try {
      ov = db.getOverview ? db.getOverview(this.coinId) : {miners: 0, workers: 0, accepted: 0, rejected: 0, stale: 0, blocksFound: 0};
    } catch (_) {
      ov = db.getOverview ? db.getOverview() : {miners: 0, workers: 0, accepted: 0, rejected: 0, stale: 0, blocksFound: 0};
    }
    const hr = this.computePoolHashrate();
    state.pool = {
      ...state.pool,
      hashrate: hr.current,
      hashrate_avg_10m: hr.avg10m,
      hashrate_avg_24h: hr.avg24h,
      miners: ov.miners,
      workers: ov.workers,
      accepted: this.accepted,
      rejected: this.rejected,
      stale: this.stale,
      blocksFound: ov.blocksFound || this.blocksFound,
    };
    state.coin = {id: this.coinId, symbol: this.coinSymbol};

    const t = Date.now();
    if (forceSample || t - (this._lastStatsSampleAt || 0) >= 60000) {
      this._lastStatsSampleAt = t;
      try {
        if (db.recordPoolStatsSample) {
          db.recordPoolStatsSample(this.coinId, {
            ts: t,
            coinSymbol: this.coinSymbol,
            hashrate: hr.current,
            miners: ov.miners,
            workers: ov.workers,
            accepted: this.accepted,
            rejected: this.rejected,
            stale: this.stale,
          });
        }
      } catch (_) {}
    }
  }
}

module.exports = {StratumServer, stratumDifficulty, shareLimit};
