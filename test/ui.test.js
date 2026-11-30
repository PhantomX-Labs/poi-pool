'use strict';

// Source-level regression guards for the public dashboard requirements. These
// complement the backend/unit tests and catch accidental reintroduction of
// page reloads, hardcoded statistics routes, or abbreviated counts.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const walk = (dir, ext) => {
  const out = [];
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, ext));
    else if (entry.name.endsWith(ext)) out.push(full);
  }
  return out;
};

const format = read('web/lib/format.ts');
assert.ok(format.includes('if (d === 0) return String(Math.trunc(x));'),
  'integer counts must never be abbreviated to 1K/2K');
assert.ok(format.includes('export function confirmationsAtHeight'),
  'live confirmations helper must exist in the web client');
assert.ok(format.includes("['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB', 'ZiB']"),
  'binary byte formatting must support KiB through ZiB');

const hooks = read('web/lib/hooks.ts');
assert.ok(hooks.includes("new EventSource('/api/events')"), 'SSE must be the primary realtime transport');
assert.ok(hooks.includes('scheduleReconnect'), 'reconnect with backoff must be implemented');
assert.ok(hooks.includes('document.hidden'), 'polling must slow down in background tabs');
assert.ok(hooks.includes("source === 'sse' ? 'live' : 'degraded'"), 'REST fallback must be reported as degraded');
assert.ok(hooks.includes("connection: eventSource ? 'degraded' : 'offline'"), 'failed REST fallback must be reported as disconnected');

const controls = read('web/components/ui/Controls.tsx');
for (const label of ['CONNECTED', 'CONNECTING', 'RECONNECTING', 'DEGRADED', 'DISCONNECTED']) {
  assert.ok(controls.includes(`'${label}'`), `live status pill must expose the ${label} state`);
}
assert.ok(controls.includes('lastUpdate'), 'live status pill must show the last update time');

const pages = walk(path.join(root, 'web/app'), '.tsx');
for (const file of pages) {
  const src = fs.readFileSync(file, 'utf8');
  assert.ok(!/location\.reload\s*\(|window\.location\s*=/.test(src),
    `${path.relative(root, file)} must not reload the page to refresh data`);
  assert.ok(!/\/statistics/.test(src), `${path.relative(root, file)} must not link to removed statistics page`);
}

const dbSource = read('lib/db.js');
assert.ok(dbSource.includes('const ACTIVE_WINDOW_MS = 5 * 60 * 1000'),
  'public worker/miner lists must use a five-minute liveness window');
assert.ok(read('lib/payout.js').includes('includeOffline: true'),
  'internal accounting must still be able to include offline workers');
assert.ok(!fs.existsSync(path.join(root, 'web/public/legacy')), 'legacy HTML pages must be removed');
assert.ok(!fs.existsSync(path.join(root, 'web/public/assets/public.js')),
  'legacy public client must be removed');

const dashboard = read('lib/dashboard.js');
assert.ok(dashboard.includes("if (p === '/api/config' && method === 'GET') {\n      if (!auth.getSession(req))"),
  'internal config endpoint must require an admin session');
assert.ok(dashboard.includes('sanitizePublicEvent'), 'SSE events must respect public visibility');
assert.ok(dashboard.includes('id: ${seq}'), 'SSE frames must carry sequence ids');
assert.ok(dashboard.includes("'getnetworkhashps', {n: 120}"),
  'non-PoI network hashrate must use named params because Core ignores positional arrays');
assert.ok(dashboard.includes('if (!isPoiMode(coin)) {'),
  'PoI mode must not call the unsupported PoW hashrate RPC');
assert.ok(dashboard.includes("'getblockcount', {}"), 'block height must use named params');
assert.ok(dashboard.includes("'getblock', {hash}"), 'block metadata must use the named hash param');
assert.ok(dashboard.includes("'getblockhash', {height: row.height}"),
  'canonical hash recovery must use the named height param');
assert.ok(dashboard.includes('pool_hashrate: poiMode ? null'), 'PoI mode must not report a fabricated zero pool hashrate');
assert.ok(dashboard.includes('hashrate: poiMode ? null'), 'PoI status must not report a fabricated zero pool hashrate');
assert.ok(dashboard.includes("active_workers_source: 'pool_worker_registry'"),
  'PoI active worker counts must be sourced from the pool worker registry');
assert.ok(dashboard.includes("capacity_source: 'pool_verified_throughput'"),
  'PoI Power must be sourced from verified pool-observed throughput');
assert.ok(dashboard.includes("hashrate_availability: poiMode ? 'not_available' : 'available'"),
  'hashrate availability must be explicit');
assert.ok(dashboard.includes('pool_luck: poiMode ?'), 'PoI mode must not present PoW pool luck');
assert.ok(dashboard.includes('pool_luck: poolLuck'), 'pool luck must be derived from backend round data');
assert.ok(dashboard.includes('estimated_rewards: poiMode ?'), 'PoI mode must not present PoW reward estimates');
assert.ok(dashboard.includes('payout.estimated_rewards'), 'reward estimate must be derived from backend data');
assert.ok(dashboard.includes('Math.min(1, Math.max(0, rawShare))'), 'SOLO probability must never exceed 100%');
assert.ok(dashboard.includes('probability_capped'), 'SOLO cap must be exposed to the UI as an explicit state');
assert.ok(dashboard.includes('getRoundShareStats'), 'luck must use shares linked to completed rounds');
assert.ok(dashboard.includes('getPayoutWindowStats'), 'PPLNS estimate must use the configured share window');
assert.ok(dashboard.includes('poiCertificateClient.ensureCertificate'), 'PoI submit must require an aggregator certificate');
assert.ok(dashboard.includes('certificate_hash: verification.certificate_hash'), 'PoI submit must return the certificate hash');
assert.ok(dashboard.includes('payout_window_top_share'), 'PPLNS contribution weighting must be auditable');
assert.ok(dashboard.includes("callRpcAsync(rpcCfg, 'getpoiinfo', {})"),
  'PoI Difficulty must be read from Core getpoiinfo');
assert.ok(dashboard.includes('poi_difficulty_display: value.toFixed(6)'),
  'the pool must only format the real Core difficulty value');
assert.ok(dashboard.includes('poi_difficulty_availability: \'available\''),
  'PoI Difficulty availability must be explicit');

const stratum = read('lib/stratum.js');
assert.ok(stratum.includes("'getnetworkinfo', {}"), 'node daemon version/connections must come from getnetworkinfo');
assert.ok(stratum.includes("'getblockreward', {height}"), 'live block reward must use named params because Core ignores positional arrays');
assert.ok(stratum.includes("'getfinalityinfo', {}"), 'live finality status must come from core RPC');
assert.ok(stratum.includes("'getcheckpointstatus', {}"), 'live checkpoint/resync state must come from core RPC');
assert.ok(stratum.includes('rpcProbeState('), 'RPC health must reflect real probe results instead of unconditional ok=true');
assert.ok(stratum.includes('synced: state.rpc.ok && Number.isFinite(height)'), 'sync status must not report healthy when Core RPC failed');

const dbSrc = read('lib/db.js');
assert.ok(dbSrc.includes('idx_shares_coin_height_ts'), 'round share lookups must be indexed');
assert.ok(dbSrc.includes('getRoundShareStats') && dbSrc.includes('getPayoutWindowStats'),
  'share window helpers must be exported for payout metrics');

const overview = read('web/app/page.tsx');
assert.ok(overview.includes('status?.pool_luck') && overview.includes('status?.estimated_rewards'),
  'overview cards must consume the backend payout metrics');
assert.ok(!overview.includes('<LastBlockCard'), 'overview must not render a Last Block Found card');
assert.ok(!/Compact bits 0x/i.test(overview), 'compact bits must not be shown in the public UI');
assert.ok(!/label="Pool Luck" value="N\/A"|label="Est\. Rewards" value="N\/A"/.test(overview),
  'luck and reward cards must not be hardcoded to N/A');
assert.ok(overview.includes('fmtCoinAmountShort(rewards.per_day)'),
  'reward card must use a compact, non-overflowing amount');
assert.ok(overview.includes('tabular-nums'), 'numeric card values must use stable digit widths');
assert.ok(overview.includes('cloneElement(icon, { size: 16'), 'status icons must use one uniform size');
assert.ok(overview.includes('items-center gap-3 border-b border-px-line/60'), 'status rows must center icon/text with consistent spacing');
assert.ok(overview.includes('flex h-full min-w-0 flex-col overflow-hidden'), 'status cards must stretch to equal height without overflow');
assert.ok(!overview.includes('border-px-border/40'), 'invalid border color utility must not be used');
for (const removed of [
  'PoI Workers', 'PoI Shares', 'Contribution Units', 'PoI Contribution Rate',
  'Network Contribution Rate', 'Network Contribution Target', 'Pool Size',
  'Reward Split', 'Supported Coins', 'PoI Mode', 'Evidence Components',
  'Chain Status', 'PoI Reward Model', 'PoW hashrate is not applicable', 'Contribution Rate'
]) {
  assert.ok(!overview.includes(removed), `PoI overview must no longer render: ${removed}`);
}
for (const id of ['statsNetBlocks', 'statsNetHr', 'statsNetD', 'statsNetNodes', 'statsNetV', 'statsNetR', 'statsNetT', 'statsPoolShare', 'priceCoin']) {
  assert.ok(overview.includes(`id="${id}"`), `React network panel must keep legacy id ${id}`);
}
assert.ok(!overview.includes('<StatusRow tkey="networkDifficulty" id="statsNetD" icon={<Gauge size={14} />} label="Difficulty" value="Not Available" />'),
  'PoI Difficulty must not remain hidden as Not Available');
assert.ok(overview.includes('label="PoI Difficulty"'), 'Network card must label the value PoI Difficulty');
assert.ok(overview.includes('value={poiDifficulty}'), 'Network card must render the Core-sourced value');
assert.ok(overview.includes('Core pacing ratio; not a PoW hash target'),
  'Network card must state that PoI Difficulty is not a PoW hash target');
for (const id of ['statsNetPoiPower', 'statsNetPoiThreshold', 'statsNetMeasuredDownload', 'statsNetMeasuredUpload', 'statsNetCapacityCheck']) {
  assert.ok(overview.includes(`id="${id}"`), `React network panel must expose PoI-native id ${id}`);
}
for (const tkey of ['blockHeight', 'hashrate', 'networkDifficulty', 'nodes', 'daemonVersion', 'blockReward', 'blockNetAge', 'netShare', 'price']) {
  assert.ok(overview.includes(`tkey="${tkey}"`), `React network panel must keep translation key ${tkey}`);
}
for (const tkey of ['poiPower', 'poiThreshold', 'poiMeasuredDownload', 'poiMeasuredUpload', 'poiCapacityCheck']) {
  assert.ok(overview.includes(`tkey="${tkey}"`), `React network panel must expose PoI-native translation key ${tkey}`);
}
assert.ok(overview.includes('Verified throughput is authoritative; rewards are unchanged'),
  'capacity UI must state that verified throughput is authoritative');
const qtOnlyBlock = overview.match(/data-qt-only="true">([\s\S]*?)<\/div>/);
assert.ok(qtOnlyBlock, 'Qt-only PoI capacity/measurement rows must be present but hidden on the pool dashboard');
for (const id of ['statsNetPoiThreshold', 'statsNetMeasuredDownload', 'statsNetMeasuredUpload', 'statsNetCapacityCheck']) {
  assert.ok(qtOnlyBlock[1].includes(`id="${id}"`), `Qt-only row ${id} must stay in the hidden DOM block`);
}
const poolCardSource = overview.slice(overview.indexOf('Pool — PhantomX'));
assert.ok(poolCardSource.includes('id="statsNetPoiPower"'), 'PoI Power must be visible in the Pool — PhantomX card');
assert.ok(poolCardSource.includes('Aggregate verified pool-observed throughput of active workers'),
  'PoI Power must be the aggregate verified pool-observed throughput');
assert.ok(poolCardSource.includes('poi_power_display'),
  'PoI Power must display the authoritative binary rate from the backend');
assert.ok(dashboard.includes('const power = verified.reduce') && dashboard.includes('Math.min(dl, ul)'),
  'backend PoI Power must use the verified effective min(download, upload) rate');
assert.ok(dashboard.includes('declared_capacity_bytes: declared > 0 ? declared : null'),
  'declared capacity must stay configuration only under declared_capacity_bytes');
assert.ok(dashboard.includes('function publicRateStats') && dashboard.includes('delete out.cumulative_units'),
  'public status and realtime payloads must not render cumulative accounting totals');
for (const id of ['statsPoolMc', 'statsPoolWc', 'statsPoolHr', 'statsPoolAvgHr', 'statsPoolE24', 'statsPoolB24', 'TTF', 'nextPay', 'health']) {
  assert.ok(overview.includes(`id="${id}"`), `React pool panel must keep legacy id ${id}`);
}
for (const tkey of ['miners', 'Workers', 'avgHR', 'currentEffort', 'blocks24', 'TTF', 'nextPay', 'health']) {
  assert.ok(overview.includes(`tkey="${tkey}"`), `React pool panel must keep translation key ${tkey}`);
}
for (const id of ['statsMinerHr', 'statsMinerAvgHr', 'statsMinerWc', 'statsTotalImmature', 'statsTotalBal', 'statsTotalPaid', 'statsTotalShares', 'statsBlocksFound']) {
  assert.ok(overview.includes(`id="${id}"`), `React miner panel must keep legacy id ${id}`);
}
for (const tkey of ['immature', 'balance', 'paid', 'shares', 'blocksFound']) {
  assert.ok(overview.includes(`tkey="${tkey}"`), `React miner panel must keep translation key ${tkey}`);
}
for (const id of ['statsTotalCoins', 'statsTotalCoins20', 'statsTotalCoins50', 'statsTotalCoins100']) {
  assert.ok(overview.includes(`id="${id}"`), `hidden forecast block must keep legacy id ${id}`);
}
assert.ok(overview.includes('blocks_found_24h'), 'Blocks 24h must come from a real 24-hour backend counter');
assert.ok(overview.includes('label="Workers"') && overview.includes('no miner'),
  'miner status panel must show explicit no-miner state instead of fabricated counters');
assert.ok(overview.includes('getPoolWallet'), 'Miner (PoI) must read wallet accounting from the real pool API');
assert.ok(overview.includes('id="minerWalletInput"'), 'Miner (PoI) must accept a wallet address before showing counters');
assert.ok(overview.includes('data-qt-only="true"') &&
  overview.includes('label="Solo blocks found"') &&
  overview.includes('minerWallet.blocks_found'),
  'Solo blocks found must stay only as a hidden legacy counter');
assert.ok(!overview.includes('No pending unpaid balance recorded by a payout cycle') &&
  !overview.includes('Accepted pool blocks for this wallet'),
  'unavailable balance notes and accepted-block note must not be displayed');
const payoutSource = read('lib/payout.js');
assert.ok(dashboard.includes('blocks_found: wallet.blocks_found'), 'wallet API must expose the real accepted-block counter');
assert.ok(dashboard.includes('immature_balance: payoutFields.immature_balance'),
  'wallet API must expose the real immature balance');
assert.ok(dashboard.includes('paid_availability: payoutFields.paid_availability'),
  'wallet API must expose real paid accounting');
assert.ok(payoutSource.includes('function walletAccounting'),
  'immature and paid balances must be derived from real payout records');
assert.ok(overview.includes('minerAmount(minerWallet.immature_balance)'),
  'Miner (PoI) Immature row must show the real immature balance');
assert.ok(overview.includes('minerAmount(minerWallet.paid)'),
  'Miner (PoI) Paid row must show the real paid balance');
assert.ok(dbSrc.includes('function acceptedBlockCount'), 'wallet block counts must come from accepted blocks only');
assert.ok(dbSrc.includes('function getPoiWalletStats'), 'wallet lookup must resolve PoI reward addresses from real workers');
assert.ok(dashboard.includes('wallet.poi_mode'), 'wallet API must preserve real PoI worker fields');
assert.ok(dashboard.includes('hashrate: wallet.hashrate != null ? wallet.hashrate : null'),
  'PoI wallet hashrate must stay null instead of being fabricated as zero');
assert.ok(overview.includes("'no miner'"),
  'unpaid balance placeholder must use the explicit English "no miner" state');

// Separate wallet pages were removed; the overview Miner (PoI) wallet lookup
// and the public wallet stats API remain the only wallet surfaces.
assert.ok(!fs.existsSync(path.join(root, 'web/app/wallet')), 'separate wallet page routes must be removed');
const appShell = read('web/components/layout/AppShell.tsx');
assert.ok(!appShell.includes("href: '/wallet'"), 'navigation must not link to the removed wallet page');
const webServer = read('web/server.js');
assert.ok(!webServer.includes('/wallet/'), 'legacy wallet page route must be removed');
// Coin pages and their public links were removed. /api/coins remains only as a
// selector source.
assert.ok(!fs.existsSync(path.join(root, 'web/app/coin')), 'separate coin page routes must be removed');
assert.ok(!fs.existsSync(path.join(root, 'web/public/legacy/coin.html')), 'legacy coin page must be removed');
assert.ok(!fs.existsSync(path.join(root, 'web/public/legacy/coins.html')), 'legacy coins page must be removed');
assert.ok(!appShell.includes("href: '/coins'"), 'navigation must not link to the removed coin page');
assert.ok(!webServer.includes('legacy/coins.html') && !webServer.includes('legacy/coin.html'),
  'server must not map removed coin page files');

const workersPage = read('web/app/workers/page.tsx');
assert.ok(workersPage.includes('declared_capacity_display'),
  'PoI workers page must show real declared capacity in binary units');
assert.ok(workersPage.includes('poiMode') && workersPage.includes('Contributions'),
  'PoI workers page must use contribution vocabulary instead of hashrate');
assert.ok(dbSrc.includes('const poiRows'), 'worker list must merge real poi_workers into the public API');
assert.ok(dbSrc.includes('function formatBinaryBytes'), 'worker capacity must be formatted in binary units');
assert.ok(dashboard.includes('if (r.poi_mode)'), 'PoI worker rows must keep PoI fields through visibility masking');

const blocks = read('web/app/blocks/page.tsx');
assert.ok(blocks.includes('confirmationsAtHeight(b.height, liveHeight)'),
  'block confirmations must be derived from the live node tip');
assert.ok(!/setInterval\s*\([^)]*load/.test(blocks),
  'blocks table must not replace rows via aggressive periodic reload');
assert.ok(blocks.includes('finality_status') && blocks.includes('bft_role'),
  'PoI block rows must expose real verifier/BFT finality evidence');
assert.ok(dbSrc.includes('ORDER BY height DESC, ts DESC'),
  'backend block ordering must be height-first newest-first, not timestamp-only');
assert.ok(blocks.includes('.sort((a: any, b: any) => (Number(b.height) || 0) - (Number(a.height) || 0)'),
  'rendered blocks must also be sorted height-first newest-first');
assert.ok(blocks.includes('<th>Finality</th><th>BFT role</th>') && blocks.includes('{b.finality_status ||') && blocks.includes('{b.bft_role ||'),
  'finality and BFT role must be separate cells, never concatenated');
assert.ok(blocks.includes('<th>Contributor</th>') &&
  blocks.includes("b.reward_address || b.pool_reward_address || b.address") &&
  blocks.includes('receives the chain reward before the pool pays contributors'),
  'PoI Contributor must be the pool reward address, not the worker payout address');
assert.ok(dashboard.includes('current_percent: currentSeconds != null ? (currentSeconds / targetSeconds) * 100 : null'),
  'effort must be elapsed divided by target interval');
assert.ok(dashboard.includes('90s of a 100s target is 90% effort') && dashboard.includes('110s is 110%'),
  'effort above 100% must be explicitly supported');
assert.ok(blocks.includes('Finalized'), 'blocks page must show the live finalized height');
assert.ok(dbSrc.includes('function recordPoiBlock'), 'finalized PoI blocks must be recorded idempotently');
assert.ok(dbSrc.includes('UPDATE blocks SET status=?, reward=?, address=?, finality_status=?, bft_role=?'),
  'idempotent block sync must refresh the pool reward address from the real binding');
assert.ok(dashboard.includes('createPoiBlockSync'), 'finalized blocks must be backfilled from the read-only node RPC');
assert.ok(dashboard.includes('recordFinalizedPoiBlock'), 'a newly finalized PoI block must be recorded from its real binding');

const paymentsPage = read('web/app/payments/page.tsx');
assert.ok(paymentsPage.includes('getPayoutStatus'), 'payments page must show real backend payout state');
assert.ok(paymentsPage.includes('not_available'), 'payments page must use explicit unavailable states');
assert.ok(!paymentsPage.includes("'N/A'"), 'payments page must not render N/A placeholders');
assert.ok(paymentsPage.includes('Failed attempts are kept for audit'),
  'payments page must explain rows without an on-chain transaction id');
assert.ok(paymentsPage.includes('<th>Time</th><th>Wallet</th><th>Amount</th><th>Status</th><th>Transaction</th>'),
  'payments table must show time, wallet, amount, status and transaction');
assert.ok(paymentsPage.includes('No on-chain transaction id: this payout attempt failed.'),
  'a failed attempt must explain why its transaction is not available');
assert.ok(paymentsPage.includes('https://explorer.phantomx.biz.id') &&
  paymentsPage.includes('href={txHref(p.txid)}'),
  'transaction must link to the PhantomX explorer');
assert.ok(paymentsPage.includes('Next payment') && paymentsPage.includes('sendmany'),
  'payments page must show the real 10-minute batched payout schedule');
assert.ok(dashboard.includes("if (p === '/api/payout/status'"), 'payout status API must exist');
assert.ok(dashboard.includes('schedule: payout.scheduleFor(st, cfg)'),
  'payout status must expose the real next-payment schedule');
assert.ok(overview.includes('Current Effort') && overview.includes('Next payment') && overview.includes('one sendmany batch'),
  'overview must show real effort and the batched 10-minute payout cycle');
const payoutSrc = read('lib/payout.js');
assert.ok(payoutSrc.includes('const GENESIS_HEIGHT = 1') &&
  payoutSrc.includes('height <= GENESIS_HEIGHT'),
  'genesis has no spendable contributor UTXO and must never be promised as payout');
assert.ok(payoutSrc.includes("status: send.status === 'sent' ? 'sent' : 'failed'"),
  'a batch without a txid must be recorded as a failed attempt, not a pending payment');
assert.ok(dbSrc.includes("UPDATE payments SET status='failed' WHERE status='pending'"),
  'legacy failed attempts must be migrated away from pending status');
assert.ok(payoutSrc.includes('const DEFAULT_INTERVAL_MS = 10 * 60 * 1000'),
  'payout interval must be 10 minutes');
assert.ok(payoutSrc.includes("2: {fee: 0.1, fee_atoms: '10000000'}") &&
  payoutSrc.includes("4: {fee: 0.01, fee_atoms: '1000000'}") &&
  payoutSrc.includes("6: {fee: 0.001, fee_atoms: '100000'}"),
  'payout fee tiers must be 0.1, 0.01, and 0.001 coin for 2/4/6 confirmations');
assert.ok(payoutSrc.includes('const DEFAULT_CONFIRMATION_TARGET = 6'),
  'default payout confirmation target must be 6');
assert.ok(payoutSrc.includes('maturity_confirmations: MATURITY') &&
  payoutSrc.includes('confirmations < MATURITY'),
  'confirmation fee tiers must not replace 100-confirmation reward maturity');
assert.ok(payoutSrc.includes('verifier_fees: []') && payoutSrc.includes('verifier_on_chain') &&
  !payoutSrc.includes("'verifier_list'"),
  'the pool batch must not re-pay the verifier share already paid by the chain coinbase');
assert.ok(dashboard.includes('fee_tier: payout.feeTierFor(cfg)'),
  'payout status must expose the active fee tier');
assert.ok(paymentsPage.includes('feeTierText') && paymentsPage.includes('Reward maturity stays at 100'),
  'payments page must show the active fee tier and distinguish it from maturity');
const adminUi = read('web/public/assets/admin.js');
const runtimeManager = read('lib/admin/runtime.js');
assert.ok(adminUi.includes('name="payout_confirmation_target"') &&
  adminUi.includes('2 confirmations · 0.1 coin fee') &&
  adminUi.includes('4 confirmations · 0.01 coin fee') &&
  adminUi.includes('6 confirmations · 0.001 coin fee'),
  'admin settings must allow selecting the 2/4/6 payout fee tier');
assert.ok(runtimeManager.includes('payout_confirmation_target must be 2, 4, or 6'),
  'admin confirmation target input must be validated');
assert.ok(payoutSrc.includes("rpc.callRpcAsync(rpcCfg, 'sendmany',"),
  'one cycle must pay all addresses through a single sendmany call');
assert.ok(payoutSrc.includes('state.pending_balances[coin.id]'),
  'wallet balance must come from the recorded payout ledger');
assert.ok(payoutSrc.includes("if (st === 'pending' && !p.txid) continue;"),
  'a failed batch without a txid must stay unpaid');
assert.ok(payoutSrc.includes('const addr = String(w.address || \'\').trim()'),
  'PoI payouts must use the registered reward address, not a worker id');
assert.ok(!payoutSrc.includes("String(w.worker_id || w.operator_id || '')"),
  'worker ids must never be treated as payout addresses');
assert.ok(payoutSrc.includes("finality_status") && payoutSrc.includes('confirmations < MATURITY'),
  'only finalized, matured pool blocks may fund payouts');
assert.ok(dashboard.includes('payout.start'), 'payout cycle must run from the unified pool process');

const gettingStarted = read('web/app/getting-started/page.tsx');
assert.ok(gettingStarted.includes('Proof of Internet Mining'), 'Getting Started must teach the actual PoI mining flow');
assert.ok(gettingStarted.includes('Register the worker with this pool'), 'Getting Started must include pool worker registration');
assert.ok(gettingStarted.includes('BFT'), 'Getting Started must explain verifier/BFT finalization');
assert.ok(!gettingStarted.includes('Wallet Dashboard'), 'removed wallet page must not be linked from Getting Started');
assert.ok(!gettingStarted.includes('stratum+tcp://pool.phantomx.biz.id'),
  'PoI instructions must not hardcode a public Stratum endpoint');

console.log('PASS UI regression guards (no reload, no statistics page, full integers, live SSE)');
