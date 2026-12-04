'use strict';

// Backfill pool-authorized PhantomX blocks from the read-only node RPC.
//
// PhantomX pool blocks are finalized by verifier/BFT attestations and do not
// generate a Stratum submitblock event. A block is recorded only when all of
// the following are true:
//   - the chain reports a finalized height covering the block,
//   - getblockhash returns the real canonical hash,
//   - getpoiblockbinding returns a real pool-session binding, and
//   - getblockreward returns real contributor/verifier reward atoms.
// The chain subsidy is deliberately not added again: contributor + verifier
// atoms are the complete 90% / 10% reward split.

const defaultRpc = require('./rpc');
const defaultDb = require('./db');
const coinRpc = require('./coin_rpc');
const logger = require('./logger');

function num(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function unwrap(value, keys = []) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of keys) if (value[key] != null) return value[key];
    const values = Object.values(value);
    if (values.length === 1) return values[0];
  }
  return value;
}

function hashOf(value) {
  const raw = unwrap(value, ['blockhash', 'block_hash', 'hash']);
  const hash = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return /^[0-9a-f]{64}$/.test(hash) ? hash : null;
}

function createPoiBlockSync({cfg = {}, rpc = defaultRpc, db = defaultDb, finalizer = null, state = null} = {}) {
  let syncing = false;

  function rpcConfig(coin) {
    return {...cfg, network: coinRpc.networkFromCoin(coin, cfg.network)};
  }

  async function syncFinalizedBlocks(coin) {
    if (!coin) return {ok: false, reason: 'no active coin'};
    if (syncing) return {ok: false, reason: 'sync already running'};
    syncing = true;
    const rpcCfg = rpcConfig(coin);
    try {
      const [chain, finality] = await Promise.all([
        rpc.callRpcAsync(rpcCfg, 'getblockchaininfo', {}).catch(() => null),
        rpc.callRpcAsync(rpcCfg, 'getfinalityinfo', {}).catch(() => null),
      ]);
      const tip = num(unwrap(chain, ['blocks', 'height', 'chain_height']));
      const finalizedHeight = num(unwrap(finality, ['finalized_height']));
      if (!tip || tip < 1) return {ok: false, reason: 'chain height unavailable'};
      // Scan up to tip so "last block found" resets when a pool block is produced.
      // Only mark blocks finalized when chain finality covers them.
      const scanTop = tip;
      const maxBlocks = Math.max(1, Math.min(5000,
        Number(cfg.poi_block_sync && cfg.poi_block_sync.max_blocks) || 200));
      const lastKnown = (db.getMaxAcceptedBlockHeight ? Number(db.getMaxAcceptedBlockHeight(coin.id)) : 0) || 0;
      const fromHeight = Math.max(1, Math.max(scanTop - maxBlocks + 1, lastKnown > 0 ? lastKnown - 5 : 1));
      let scanned = 0, authorized = 0, recorded = 0, failed = 0;

      for (let height = fromHeight; height <= scanTop; height++) {
        const existing = db.getAcceptedBlockAtHeight ? db.getAcceptedBlockAtHeight(coin.id, height) : null;
        if (existing) {
          // Fast path: already known. Seed state.lastBlock if needed, but skip RPC calls.
          if (state) {
            const prev = state.lastBlock;
            if (!prev || Number(height) >= Number(prev.height || 0)) {
              const sameHash = prev && String(prev.hash || '').toLowerCase() === String(existing.hash || '').toLowerCase();
              state.lastBlock = {
                height: Number(existing.height || height),
                hash: String(existing.hash || ''),
                ts: (sameHash && Number(prev.ts) > 0) ? Number(prev.ts) : Number(existing.ts || Date.now()),
                coinId: coin.id, coinSymbol: coin.symbol,
                address: existing.address || '',
                worker: existing.worker || '',
                status: existing.status || 'accepted',
                reward: existing.reward,
                confirmations: Math.max(0, tip - Number(existing.height || height) + 1),
              };
            }
          }
          // Refresh finality for recent known blocks near tip only.
          const nearTip = height >= scanTop - 5;
          if (!nearTip) continue;
          if (String(existing.finality_status || '') === 'finalized' && finalizedHeight && height <= finalizedHeight) continue;
          // fall through to refresh this block
        }
        scanned++;
        let hash = null;
        try {
          hash = hashOf(await rpc.callRpcAsync(rpcCfg, 'getblockhash', {height}));
        } catch (_) {
          failed++;
          continue;
        }
        if (!hash) { failed++; continue; }

        let binding = null;
        try {
          binding = await rpc.callRpcAsync(rpcCfg, 'getpoiblockbinding', {block_hash: hash});
        } catch (_) {
          // A missing binding means this is not a pool-authorized block.
          continue;
        }
        const workerId = String(binding && binding.session_worker_id || '').trim();
        const rewardAddress = String(binding && binding.reward_address || '').trim();
        if (!workerId || !rewardAddress) continue;
        authorized++;

        let rewardInfo = null;
        try {
          rewardInfo = await rpc.callRpcAsync(rpcCfg, 'getblockreward', {height});
        } catch (_) {
          failed++;
          continue;
        }
        const source = rewardInfo && (rewardInfo.result || rewardInfo);
        const poiAtoms = num(source && source.poi_atoms);
        const verifierAtoms = num(source && source.verifier_atoms);
        if (poiAtoms == null || verifierAtoms == null || poiAtoms <= 0 || verifierAtoms <= 0) {
          failed++;
          continue;
        }

        const isFinalized = finalizedHeight && height <= finalizedHeight;
        const result = db.recordPoiBlock({
          coinId: coin.id,
          coinSymbol: coin.symbol,
          height,
          hash,
          address: rewardAddress,
          worker: workerId,
          reward: (poiAtoms + verifierAtoms) / 1e8,
          status: 'accepted',
          confirmations: Math.max(0, tip - height + 1),
          finality_status: isFinalized ? 'finalized' : 'pending_attestation',
          bft_role: 'finalization_only',
        });
        if (result && result.ok) {
          if (result.inserted) recorded++;
          if (state) {
            const prev = state.lastBlock;
            if (!prev || Number(height) >= Number(prev.height || 0)) {
              const sameHash = prev && String(prev.hash || '').toLowerCase() === hash;
              const ts = (sameHash && Number(prev.ts) > 0)
                ? Number(prev.ts)
                : (Number(result.ts) > 0 ? Number(result.ts) : Date.now());
              state.lastBlock = {
                height, hash, ts,
                coinId: coin.id, coinSymbol: coin.symbol,
                address: rewardAddress, worker: workerId, status: 'accepted',
                reward: (poiAtoms + verifierAtoms) / 1e8,
                confirmations: Math.max(0, tip - height + 1),
              };
            }
          }
        } else failed++;
      }

      const out = {
        ok: true,
        coin_id: coin.id,
        chain_height: tip,
        finalized_height: finalizedHeight,
        scanned,
        authorized,
        recorded,
        failed,
      };
      if (recorded) logger.info('poi', 'Recorded %d finalized pool block(s) from the node', [recorded]);
      return out;
    } catch (e) {
      return {ok: false, reason: e && e.message ? e.message : String(e)};
    } finally {
      syncing = false;
    }
  }

  function start(coinProvider, intervalMs = 60000) {
    const run = async () => {
      let coin = null;
      try { coin = coinProvider && coinProvider(); } catch (_) {}
      if (!coin) return;
      // Keep the configured verifiers online independently of new blocks so a
      // temporary production pause cannot permanently trip fail-closed.
      if (finalizer && finalizer.refreshVerifierLiveness) {
        try { await finalizer.refreshVerifierLiveness(); } catch (_) {}
      }
      void syncFinalizedBlocks(coin).catch(() => {});
    };
    run();
    const timer = setInterval(run, Math.max(1000, Number(intervalMs) || 60000));
    if (timer && timer.unref) timer.unref();
    return () => clearInterval(timer);
  }

  return {syncFinalizedBlocks, start};
}

module.exports = {createPoiBlockSync};
