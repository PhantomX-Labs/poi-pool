'use strict';

const fs = require('fs');
const path = require('path');
const coinRpc = require('./coin_rpc');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'payout_state.json');
const MATURITY = 100; // coinbase/epoch reward maturity in blocks
// PhantomX genesis has no spendable contributor UTXO. Counting it as matured
// would make the pool promise more than its wallet can actually send.
const GENESIS_HEIGHT = 1;
const DEFAULT_INTERVAL_MS = 10 * 60 * 1000; // PoI contributor settlement cycle
const MIN_INTERVAL_MS = 10 * 1000; // shortest accepted cycle; used for local 10s testing
// Payout confirmation targets and their fee per batch, not per address.
// Maturity stays at 100 blocks; these tiers only choose broadcast priority.
// Atoms are internal accounting only; the daemon RPC accepts PHX amounts.
const CONFIRMATION_FEE_TIERS = Object.freeze({
  2: {fee: 0.1, fee_atoms: '10000000'},
  4: {fee: 0.01, fee_atoms: '1000000'},
  6: {fee: 0.001, fee_atoms: '100000'},
});
const DEFAULT_CONFIRMATION_TARGET = 6;

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function bech32Polymod(values) {
  let chk = 1;
  for (const v of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    if (top & 1) chk ^= 0x3b6a57b2;
    if (top & 2) chk ^= 0x26508e6d;
    if (top & 4) chk ^= 0x1ea119fa;
    if (top & 8) chk ^= 0x3d4233dd;
    if (top & 16) chk ^= 0x2a1462b3;
  }
  return chk >>> 0;
}

function bech32HrpExpand(hrp) {
  const out = [];
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
  return out;
}

// A malformed reward address must never enter a sendmany batch. The daemon
// validates every recipient before signing, so one placeholder would block
// every genuine contributor in the same cycle. This is only a format guard;
// the daemon remains the authority for address ownership and signing.
function isPayableAddress(value) {
  const addr = String(value || '').trim();
  if (!addr || addr.length > 90) return false;
  const lower = addr.toLowerCase();
  const upper = addr.toUpperCase();
  if (addr !== lower && addr !== upper) return false;
  const separator = lower.lastIndexOf('1');
  if (separator < 1 || separator + 7 > lower.length) return false;
  const hrp = lower.slice(0, separator);
  if (!/^[a-z0-9]+$/.test(hrp)) return false;
  const values = [];
  for (const ch of lower.slice(separator + 1)) {
    const index = BECH32_CHARSET.indexOf(ch);
    if (index < 0) return false;
    values.push(index);
  }
  // PhantomX uses the bech32m checksum; plain bech32 is accepted as well so
  // older addresses are not rejected without an on-chain validation RPC.
  const checksum = bech32Polymod(bech32HrpExpand(hrp).concat(values));
  return checksum === 1 || checksum === 0x2bc830a3;
}

function configuredConfirmationTarget(cfg) {
  const settings = cfg && cfg._runtime && cfg._runtime.getSettings
    ? cfg._runtime.getSettings() : null;
  const raw = settings && settings.payout_confirmation_target != null
    ? settings.payout_confirmation_target
    : (cfg && cfg.payouts && cfg.payouts.confirmation_target);
  const target = Number(raw);
  return Object.prototype.hasOwnProperty.call(CONFIRMATION_FEE_TIERS, target)
    ? target : DEFAULT_CONFIRMATION_TARGET;
}

function feeTierFor(cfg) {
  const confirmationTarget = configuredConfirmationTarget(cfg);
  const tier = CONFIRMATION_FEE_TIERS[confirmationTarget];
  return {
    confirmation_target: confirmationTarget,
    fee: tier.fee,
    fee_atoms: tier.fee_atoms,
    fee_is_per_batch: true,
    maturity_confirmations: MATURITY,
  };
}

function confirmationFeeTiers() {
  return Object.entries(CONFIRMATION_FEE_TIERS)
    .map(([target, tier]) => ({
      confirmation_target: Number(target),
      fee: tier.fee,
      fee_atoms: tier.fee_atoms,
    }))
    .sort((a, b) => a.confirmation_target - b.confirmation_target);
}

function configuredInterval(cfg) {
  const raw = cfg && cfg.payouts && cfg.payouts.interval_ms;
  const value = Number(raw);
  return Number.isFinite(value) && value >= MIN_INTERVAL_MS ? value : DEFAULT_INTERVAL_MS;
}

function scheduleFor(state, cfg) {
  const intervalMs = configuredInterval(cfg);
  const last = state && state.last_run ? Date.parse(state.last_run) : NaN;
  const nextMs = Number.isFinite(last) ? last + intervalMs : null;
  const secondsRemaining = nextMs != null ? Math.max(0, Math.floor((nextMs - Date.now()) / 1000)) : null;
  return {
    status: nextMs != null ? 'scheduled' : 'not_available',
    interval_ms: intervalMs,
    interval_minutes: intervalMs / 60_000,
    last_run: state && state.last_run ? state.last_run : null,
    next_payment_at: nextMs != null ? new Date(nextMs).toISOString() : null,
    seconds_remaining: secondsRemaining,
    fee_tier: feeTierFor(cfg),
  };
}

function ensure() { fs.mkdirSync(DATA_DIR, { recursive: true }); }
function loadState() {
  ensure();
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (_) {}
  return { last_run: null, balances: {}, pending_balances: {}, payments: [], verifier_fee_paid: {}, poi_last_epoch_paid: {} };
}
function saveState(s) {
  ensure();
  fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(s, null, 2));
  fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
}
function toNum(v, d = 0) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function isPoiMode(cfg, coin) {
  const direct = String((cfg.network && (cfg.network.protocol || cfg.network.rpc_type)) || '').toLowerCase();
  if (direct === 'phantomx' || direct === 'phx') return true;
  const dc = (coin && coin.daemon_config) || {};
  const p = String(dc.rpc_protocol || dc.protocol || '').toLowerCase();
  return p === 'phantomx' || p === 'phx';
}

// --- PoW/PPLNS (legacy) ---
function computePending(cfg, db, coin) {
  const coinId = coin.id;
  const rewardCfg = (cfg && cfg.rewards) || {};
  const minPayout = toNum(coin.min_payout != null ? coin.min_payout : rewardCfg.minimum_payout, 0.01);
  const poolFeePct = toNum(coin.fee_percent != null ? coin.fee_percent : rewardCfg.pool_fee, 1.0);
  const blocks = db.queryBlocks ? db.queryBlocks(coinId, { limit: 200, offset: 0 }).blocks : [];
  const accepted = blocks.filter(b => {
    const st = String(b.status || '').toLowerCase();
    if (st === 'immature' || st === 'orphaned' || st === 'rejected') return false;
    if (st !== 'accepted' && st !== 'confirmed') return false;
    return Number(b.confirmations || 0) >= MATURITY;
  });
  const windowTarget = Math.max(1, toNum(cfg.rewards && cfg.rewards.pplns_window, 2) * toNum(coin.difficulty || 1, 1));
  const window = db.getPayoutWindowStats ? db.getPayoutWindowStats(coinId, windowTarget) : { work: 0, by_address: {} };
  const totalWork = toNum(window.work, 0);
  const byAddr = window.by_address || {};
  const paidRows = db.queryPayments ? db.queryPayments(coinId, { limit: 10000, offset: 0 }).payments : [];
  const paidByAddr = {};
  for (const p of paidRows) {
    const st = String(p.status || '').toLowerCase();
    if (!['paid', 'confirmed', 'sent', 'success', 'pending'].includes(st)) continue;
    // A pending row without a transaction id did not reach the chain. It must
    // remain visible as unpaid instead of being silently treated as settled.
    if (st === 'pending' && !p.txid) continue;
    const a = String(p.address || '');
    paidByAddr[a] = (paidByAddr[a] || 0) + toNum(p.amount, 0);
  }
  let totalReward = 0;
  for (const b of accepted) {
    const reward = toNum(b.reward, 0);
    if (reward <= 0) continue;
    totalReward += reward;
  }
  const poiBase = totalReward * 0.90;
  const poolFee = poiBase * (poolFeePct / 100);
  const distributablePoi = Math.max(0, poiBase - poolFee);
  const verifierBase = totalReward * 0.10;
  const pending = {};
  if (totalWork > 0) {
    for (const [addr, work] of Object.entries(byAddr)) {
      if (!addr) continue;
      const share = toNum(work, 0) / totalWork;
      const gross = distributablePoi * share;
      const already = toNum(paidByAddr[addr], 0);
      const due = gross - already;
      if (due > 0) pending[addr] = { address: addr, due, gross, already_paid: already, share };
    }
  }
  return { coin_id: coinId, total_reward: totalReward, distributable_poi: distributablePoi, verifier_base_reserved: verifierBase, pool_fee: poolFee, min_payout: minPayout, total_work: totalWork, pending, verifier_fees: [] };
}

// --- PoI payout accounting ---
// The chain coinbase already pays the 10% verifier share directly to verifier
// addresses. The pool wallet only holds the 90% contributor share, so the
// batched sendmany distributes that contributor portion by real contribution
// units. Pool fee is operator-configured and taken from the contributor portion.
// Only non-genesis blocks with confirmations >= MATURITY count.
function rewardSplitAtoms(reward) {
  const atoms = BigInt(Math.round(toNum(reward, 0) * 1e8));
  if (atoms <= 0n) return {poi: 0n, verifier: 0n};
  const verifier = atoms / 10n; // floor(total * 10%) as in PhantomX rewards.cpp
  return {poi: atoms - verifier, verifier};
}

// Pool-owned and verifier addresses must never appear as sendmany recipients.
// The pool wallet keeps its own share; verifiers are paid by the coinbase.
async function excludedPayoutAddresses(cfg, rpcCfg, rpc, rewardCfg) {
  const excluded = new Set();
  const push = (value) => {
    for (const item of String(value ?? '').split(',')) {
      const address = item.trim();
      if (address) excluded.add(address);
    }
  };
  push(rewardCfg.pool_poi_address);
  push(rewardCfg.pool_address);
  push(rewardCfg.pool_reward_address);
  try {
    const info = await rpc.callRpcAsync(rpcCfg, 'getpoiinfo', {});
    push(info?.pool_poi_reward_address);
    // The pool coinbase destination must never be a payout recipient. The
    // session's reward_address is the worker's ledger payout identity and is
    // intentionally NOT excluded; excluding it would make payouts impossible.
    push(info?.pool_session_pool_reward_address);
    push(info?.verifier_reward_address);
    push(info?.verifier_reward_addresses);
  } catch (_) {
    // If Core cannot report its reward configuration, only locally configured
    // addresses are excluded. Never guess an address from a worker id.
  }
  return excluded;
}

async function computePendingPoi(cfg, db, rpc, coin) {
  const coinId = coin.id;
  const rewardCfg = (cfg && cfg.rewards) || {};
  const minPayout = toNum(coin.min_payout != null ? coin.min_payout : rewardCfg.minimum_payout, 0.01);
  const poolFeePct = toNum(coin.fee_percent != null ? coin.fee_percent : rewardCfg.pool_fee, 1.0);
  const rpcCfg = {...cfg, network: coinRpc.networkFromCoin(coin, cfg && cfg.network)};
  const excludedAddresses = await excludedPayoutAddresses(cfg, rpcCfg, rpc, rewardCfg);

  let tipHeight = 0;
  try {
    const c = await rpc.callRpcAsync(rpcCfg, 'getblockcount', {});
    tipHeight = Number((c && typeof c === 'object') ? (c.block_count ?? c.count ?? c.height ?? c) : c);
  } catch (_) { tipHeight = 0; }
  if (!Number.isFinite(tipHeight) || tipHeight < 0) tipHeight = 0;
  const matureHeight = tipHeight - MATURITY + 1; // blocks with height <= matureHeight have >=100 confs

  // Only pool-authorized, verifier/BFT-finalized blocks recorded by this pool
  // are distributable. Never count unrelated chain rewards or the subsidy
  // field twice: the stored reward is already poi_atoms + verifier_atoms.
  const blocks = db.getBlocks ? db.getBlocks(1000, coinId) : [];
  let totalRewardAtoms = 0n;
  let poiAtoms = 0n;
  let verifierAtoms = 0n;
  let countedBlocks = 0;
  for (const b of blocks) {
    const height = Number(b.height) || 0;
    const confirmations = tipHeight > 0 ? (tipHeight - height + 1) : toNum(b.confirmations, 0);
    const finalized = String(b.finality_status || '') === 'finalized' || String(b.bft_role || '') === 'finalization_only';
    const status = String(b.status || '').toLowerCase();
    const reward = toNum(b.reward, 0);
    if (!finalized || height <= GENESIS_HEIGHT || confirmations < MATURITY || reward <= 0) continue;
    if (status !== 'accepted' && status !== 'confirmed') continue;
    const split = rewardSplitAtoms(reward);
    totalRewardAtoms += split.poi + split.verifier;
    poiAtoms += split.poi;
    verifierAtoms += split.verifier;
    countedBlocks++;
  }

  const totalReward = Number(totalRewardAtoms) / 1e8;
  const poiBase = Number(poiAtoms) / 1e8;
  const poolFee = Number(poiAtoms * BigInt(Math.round(poolFeePct * 100)) / 10000n) / 1e8;
  const distributablePoi = Math.max(0, poiBase - poolFee);
  // Verifier atoms are already on-chain coinbase outputs, never re-sent by the pool.
  const verifierOnChain = Number(verifierAtoms) / 1e8;

  // Contribution units and worker reward addresses come from the real PoI
  // tables. A worker id such as "<address>.qt-wallet" is not a payout address.
  const stats = db.getPoiPoolStats ? db.getPoiPoolStats(coinId, null) : { totals: { units: 0 } };
  const totalUnits = toNum(stats && stats.totals && stats.totals.units, 0);
  // Accounting must include workers that went offline: their confirmed
  // contribution units are still owed. Only the public worker list hides them.
  const listed = db.listPoiWorkers ? db.listPoiWorkers(coinId, { limit: 10000, offset: 0, includeOffline: true }) : { workers: [] };
  const workers = Array.isArray(listed && listed.workers) ? listed.workers : [];

  const paidRows = db.queryPayments ? db.queryPayments(coinId, { limit: 10000, offset: 0 }).payments : [];
  const paidByAddr = {};
  for (const p of paidRows) {
    const st = String(p.status || '').toLowerCase();
    if (!['paid', 'confirmed', 'sent', 'success', 'pending'].includes(st)) continue;
    // A failed batch is recorded as pending with no txid. Keep those atoms
    // unpaid so the wallet panel and the next cycle both tell the truth.
    if (st === 'pending' && !p.txid) continue;
    const a = String(p.address || '');
    if (a) paidByAddr[a] = (paidByAddr[a] || 0) + toNum(p.amount, 0);
  }

  const pending = {};
  if (totalUnits > 0 && totalReward > 0) {
    for (const w of workers) {
      const units = toNum(w.units, 0);
      const addr = String(w.address || '').trim();
      if (units <= 0 || !addr || addr.includes('.') || excludedAddresses.has(addr)) continue;
      const share = units / totalUnits;
      const gross = distributablePoi * share;
      const already = toNum(paidByAddr[addr], 0);
      const due = gross - already;
      if (due > 0) pending[addr] = { address: addr, worker_id: w.worker_id, due, gross, already_paid: already, share, units };
    }
  }

  return {
    mode: 'poi', coin_id: coinId, tip_height: tipHeight, mature_height: matureHeight,
    maturity: MATURITY, counted_blocks: countedBlocks, total_reward: totalReward,
    distributable_poi: distributablePoi, verifier_on_chain: verifierOnChain,
    pool_fee: poolFee, min_payout: minPayout, total_units: totalUnits,
    pending, verifier_fees: [], excluded_self_addresses: [...excludedAddresses],
  };
}

function amountToAtoms(amount) {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) return 0n;
  return BigInt(Math.floor(value * 1e8 + 0.5));
}

function atomsToPhx(atoms) {
  const value = BigInt(atoms);
  const whole = value / 100000000n;
  const fraction = (value % 100000000n).toString().padStart(8, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

// One on-chain transaction pays every contributor in the cycle.
// The daemon's sendmany RPC validates all addresses before signing, so a bad
// address cannot block or duplicate the rest of the batch.
async function sendManyPayments(rpc, cfg, coin, payments) {
  const atomAmounts = {};
  const recipients = new Set();
  const feeTier = feeTierFor(cfg);
  for (const p of payments) {
    const atoms = amountToAtoms(p.amount);
    if (atoms <= 0n || !p.address) continue;
    const current = atomAmounts[p.address] ? BigInt(atomAmounts[p.address]) : 0n;
    atomAmounts[p.address] = (current + atoms).toString();
    recipients.add(p.address);
  }
  if (!Object.keys(atomAmounts).length) {
    return { status: 'pending', error: 'no payable addresses', batch: true, address_count: 0, fee_tier: feeTier };
  }
  const amounts = {};
  for (const [address, atoms] of Object.entries(atomAmounts)) amounts[address] = atomsToPhx(atoms);
  try {
    const rpcCfg = {...cfg, network: coinRpc.networkFromCoin(coin, cfg && cfg.network)};
    const res = await rpc.callRpcAsync(rpcCfg, 'sendmany', {
      amounts_json: JSON.stringify(amounts),
      fee: atomsToPhx(feeTier.fee_atoms),
    });
    const txid = res && (res.txid || res.result || (typeof res === 'string' ? res : null));
    if (txid) return { status: 'sent', txid, batch: true, address_count: recipients.size, fee_tier: feeTier };
    return { status: 'pending', error: 'sendmany did not return a transaction id', batch: true, address_count: recipients.size, fee_tier: feeTier };
  } catch (e) {
    return { status: 'pending', error: e && e.message ? e.message : String(e), batch: true, address_count: recipients.size, fee_tier: feeTier };
  }
}

async function runCycle(cfg, db, rpc, logger) {
  const state = loadState();
  const runtime = cfg && cfg._runtime;
  const coins = runtime && runtime.getCoins ? runtime.getCoins() : [{ id: 1, symbol: 'PHX', min_payout: cfg?.rewards?.minimum_payout ?? 0.01 }];
  const active = runtime && runtime.getActiveCoin ? runtime.getActiveCoin() : coins.find((c) => c.enabled !== false);
  const poi = isPoiMode(cfg, active);
  const results = [];
  state.pending_balances = state.pending_balances || {};
  state.verifier_fee_paid = state.verifier_fee_paid || {};

  for (const coin of coins) {
    if (coin.enabled === false) continue;
    const calc = poi ? await computePendingPoi(cfg, db, rpc, coin) : computePending(cfg, db, coin);
    const minPayout = calc.min_payout;
    const batch = [];
    const invalidAddresses = [];
    const pendingSnapshot = {};

    // Save the real unpaid accounting for the wallet panel. Entries below the
    // minimum payout remain pending; they are not rounded away or sent early.
    // A malformed reward address stays pending and is never placed in a batch:
    // one bad recipient would make the daemon reject every genuine payment.
    for (const [addr, info] of Object.entries(calc.pending || {})) {
      const due = Math.floor(Number(info.due || 0) * 1e8) / 1e8;
      if (due > 0) pendingSnapshot[addr] = due;
      if (due < minPayout) continue;
      if (!isPayableAddress(addr)) {
        invalidAddresses.push({ address: addr, amount: due, type: poi ? 'poi_worker' : 'worker' });
        continue;
      }
      batch.push({ address: addr, amount: due, type: poi ? 'poi_worker' : 'worker' });
    }

    const cycleTs = new Date().toISOString();
    for (const item of invalidAddresses) {
      // Audit only: no sendmany happened, so there is no payment row or txid.
      const error = 'Reward address is not a valid PhantomX address; no sendmany attempted';
      logger && logger.warn && logger.warn('payout', '%s for %s', [error, item.address]);
      results.push({
        coin: coin.symbol, type: item.type, address: item.address, amount: item.amount,
        status: 'failed', error, batch: false, address_count: 0,
      });
    }
    if (batch.length) {
      const send = await sendManyPayments(rpc, cfg, coin, batch);
      for (const item of batch) {
        try {
          db.recordPayment({
            coinId: coin.id, coinSymbol: coin.symbol, address: item.address,
            amount: item.amount, txid: send.txid || null,
            status: send.status === 'sent' ? 'sent' : 'failed', ts: Date.now(),
          });
        } catch (e) {
          logger && logger.warn && logger.warn('payout', 'recordPayment failed: %s', [e && e.message]);
        }
        if (send.status === 'sent' && item.key) {
          state.verifier_fee_paid[item.key] = {...send, amount: item.amount, ts: Date.now(), height: item.height};
        }
        // A successful batch removes the settled amount from the public
        // pending balance. A failed or ambiguous batch keeps it pending.
        if (send.status === 'sent' && pendingSnapshot[item.address] != null) {
          const remaining = Math.floor((pendingSnapshot[item.address] - item.amount) * 1e8) / 1e8;
          if (remaining > 0) pendingSnapshot[item.address] = remaining;
          else delete pendingSnapshot[item.address];
        }
        results.push({
          coin: coin.symbol, type: item.type, address: item.address, amount: item.amount,
          ...(item.height != null ? {height: item.height} : {}), ...send,
        });
      }
    }

    state.pending_balances[coin.id] = {
      coin: coin.symbol,
      updated_at: cycleTs,
      addresses: pendingSnapshot,
    };
  }

  state.last_run = new Date().toISOString();
  state.last_mode = poi ? 'poi' : 'pow';
  state.interval_ms = configuredInterval(cfg);
  state.next_payment_at = scheduleFor(state, cfg).next_payment_at;
  state.fee_tier = feeTierFor(cfg);
  state.last_results = results.slice(-200);
  saveState(state);
  return {
    ok: true, last_run: state.last_run, mode: state.last_mode, payments: results,
    fee_tier: state.fee_tier, state_file: STATE_FILE,
  };
}

function start(cfg, db, rpc, logger, intervalMs) {
  const interval = Number.isFinite(Number(intervalMs)) && Number(intervalMs) >= MIN_INTERVAL_MS
    ? Number(intervalMs) : configuredInterval(cfg);
  let timer = null;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await runCycle(cfg, db, rpc, logger);
      if (r.payments.length) logger && logger.info && logger.info('payout', 'auto payout cycle (%s): %d payments via sendmany', [r.mode, r.payments.length]);
    } catch (e) {
      logger && logger.error && logger.error('payout', 'cycle error: %s', [e && e.message]);
    } finally { running = false; }
  };
  timer = setInterval(tick, interval);
  setTimeout(tick, Math.min(15_000, interval));
  return { stop() { if (timer) clearInterval(timer); timer = null; }, runOnce: tick, interval_ms: interval };
}

// Wallet-facing accounting derived from the same real records the payout
// engine uses: successful payments are paid, and finalized non-genesis pool
// blocks below MATURITY are immature. Nothing is invented when records are missing.
function walletAccounting(cfg, db, coin, address, tipHeight) {
  const rewardCfg = (cfg && cfg.rewards) || {};
  const poolFeePct = toNum(coin && coin.fee_percent != null ? coin.fee_percent : rewardCfg.pool_fee, 1.0);
  const addr = String(address || '').trim();

  const paidRows = [];
  if (db && db.queryPayments) {
    let offset = 0;
    for (;;) {
      const q = db.queryPayments(coin.id, {limit: 500, offset, address: addr}) || {};
      const rows = Array.isArray(q.payments) ? q.payments : [];
      paidRows.push(...rows);
      offset += rows.length;
      if (!rows.length || !q.total || offset >= Number(q.total)) break;
    }
  }
  let paid = 0;
  let paidTs = 0;
  for (const p of paidRows) {
    const st = String(p.status || '').toLowerCase();
    if (!['paid', 'confirmed', 'sent', 'success', 'pending'].includes(st)) continue;
    // A pending row without a txid never reached the chain, so it is unpaid.
    if (st === 'pending' && !p.txid) continue;
    paid += toNum(p.amount, 0);
    paidTs = Math.max(paidTs, Number(p.ts) || 0);
  }

  const tip = Number(tipHeight);
  let immature = null;
  let immatureTs = 0;
  let immatureNote = 'Live node height is unavailable, so immature rewards cannot be calculated.';
  if (Number.isFinite(tip) && tip > 0 && addr) {
    const blocks = db && db.getBlocks ? db.getBlocks(1000, coin.id) : [];
    const stats = db && db.getPoiPoolStats ? db.getPoiPoolStats(coin.id, null) : null;
    const totalUnits = toNum(stats && stats.totals && stats.totals.units, 0);
    const listed = db && db.listPoiWorkers ? db.listPoiWorkers(coin.id, {limit: 10000, offset: 0, includeOffline: true}) : {workers: []};
    const workerUnits = (Array.isArray(listed && listed.workers) ? listed.workers : [])
      .reduce((sum, w) => String(w.address || '').trim() === addr ? sum + toNum(w.units, 0) : sum, 0);
    let immatureReward = 0;
    let immatureCount = 0;
    for (const b of blocks) {
      const height = Number(b.height) || 0;
      const confirmations = tip - height + 1;
      if (height <= GENESIS_HEIGHT || confirmations < 1 || confirmations >= MATURITY) continue;
      if (String(b.finality_status || '') !== 'finalized' || String(b.bft_role || '') !== 'finalization_only') continue;
      const status = String(b.status || '').toLowerCase();
      if (status !== 'accepted' && status !== 'confirmed') continue;
      if (String(b.address || '').trim() !== addr) continue;
      const reward = toNum(b.reward, 0);
      if (reward <= 0) continue;
      immatureReward += reward;
      immatureCount++;
      immatureTs = Math.max(immatureTs, Number(b.ts) || 0);
    }
    if (!immatureCount) {
      immature = 0;
      immatureNote = `No finalized pool block for this wallet below ${MATURITY} confirmations`;
    } else if (totalUnits <= 0 || workerUnits <= 0) {
      immatureNote = 'Contribution units are not available for this wallet';
    } else {
      const share = workerUnits / totalUnits;
      immature = Math.floor(immatureReward * 0.90 * (1 - poolFeePct / 100) * share * 1e8) / 1e8;
      immatureNote = `Finalized reward share from ${immatureCount} block${immatureCount === 1 ? '' : 's'} below ${MATURITY} confirmations`;
    }
  }

  return {
    paid_balance: paid,
    paid_availability: 'available',
    paid_as_of: paidTs ? new Date(paidTs).toISOString() : null,
    immature_balance: immature,
    immature_availability: immature != null ? 'available' : 'not_available',
    immature_as_of: immatureTs ? new Date(immatureTs).toISOString() : null,
    immature_note: immatureNote,
  };
}

module.exports = {
  start, runCycle, computePending, computePendingPoi, walletAccounting, loadState,
  scheduleFor, configuredInterval, configuredConfirmationTarget, feeTierFor,
  confirmationFeeTiers, sendManyPayments, isPayableAddress, STATE_FILE, MATURITY,
  DEFAULT_INTERVAL_MS, CONFIRMATION_FEE_TIERS, DEFAULT_CONFIRMATION_TARGET,
};
