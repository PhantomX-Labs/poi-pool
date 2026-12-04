'use client';

import { cloneElement, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Activity, Cpu, Users, Boxes, Coins, ArrowRight, Server, Wifi, Gauge, Percent, Clock, TrendingUp, HardDrive } from 'lucide-react';
import { PageHeader, StatCard, Card, CardHeader, CardTitle, CardContent, EmptyState, StatusBadge, LiveValue, LiveStatusPill, ErrorBanner } from '@/components/ui';
import { HashrateChart } from '@/components/charts/LazyHashrateChart';
import { getCoins, getPoolHashrate, getPoolWallet, getPoiSeries, getPayoutStatus } from '@/lib/api';
import { useLiveStatus } from '@/lib/hooks';
import { fmtCoinAmount, fmtCoinAmountShort, fmtHashrate, fmtNum, fmtPercent, fmtDuration, fmtBytes, fmtAgo, fmtDate } from '@/lib/format';

function StatusRow({ label, value, note, tkey, id, icon }: { label: string; value: any; note?: string; tkey?: string; id?: string; icon?: any }) {
  return (
    <div className="flex items-center gap-3 border-b border-px-line/60 py-2.5 text-sm leading-5 last:border-b-0">
      <span className="flex h-5 w-5 shrink-0 items-center justify-center text-px-muted">
        {icon ? cloneElement(icon, { size: 16, className: 'h-4 w-4' }) : null}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center justify-between gap-3">
          <span className="min-w-0 truncate text-px-muted">
            <span {...(tkey ? { tkey } : {})}>{label}</span>
            <span className="ml-1 text-px-muted/60">:</span>
          </span>
          <span id={id} className="min-w-0 max-w-[65%] break-words text-right font-medium tabular-nums text-px-ink">
            {value ?? 'Not Available'}
          </span>
        </span>
        {note ? <span className="mt-0.5 block text-right text-xs leading-4 text-px-muted/80">{note}</span> : null}
      </span>
    </div>
  );
}

export default function OverviewPage() {
  // Hashrate / shares / blocks are pushed over SSE and refreshed every few
  // seconds, so the page never needs a manual refresh.
  const {status, lastUpdate, connection} = useLiveStatus(1000);
  const [coinList, setCoinList] = useState<any[]>([]);
  const [hashrate, setHashrate] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The Miner (PoI) panel is wallet-driven: it shows real pool accounting only
  // after a wallet address is entered. Nothing is fabricated for an empty input.
  const [minerInput, setMinerInput] = useState('');
  const [minerAddress, setMinerAddress] = useState('');
  const [minerWallet, setMinerWallet] = useState<any>(null);
  const [minerError, setMinerError] = useState<string | null>(null);
  const [payoutState, setPayoutState] = useState<any>(null);

  useEffect(() => {
    getCoins()
      .then((c) => setCoinList(Array.isArray(c?.coins) ? c.coins : []))
      .catch((e: any) => setError(e?.message || 'Failed to load coins'))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    let active = true;
    const loadPayout = () => getPayoutStatus()
      .then((s) => { if (active) setPayoutState(s); })
      .catch(() => { if (active) setPayoutState(null); });
    loadPayout();
    const id = setInterval(loadPayout, 30000);
    return () => { active = false; clearInterval(id); };
  }, []);

  const configured: any[] = Array.isArray(status?.public?.coins) && status.public.coins.length
    ? status.public.coins
    : coinList;
  const chartSymbol = configured.find((x: any) => x.primary)?.symbol
    || configured.find((x: any) => x.enabled !== false)?.symbol
    || configured[0]?.symbol;

  // PHX is Proof-of-Internet only. Default to PoI before the first live status
  // arrives so the legacy PoW cards are never rendered during hydration.
  const poiModeEarly = status ? status.mode === 'proof_of_internet' : true;

  useEffect(() => {
    if (!chartSymbol) return;
    let active = true;
    const loadChart = async () => {
      if (poiModeEarly) {
        // PoI chart shows validated contribution units per bucket, not hashrate.
        const ps = await getPoiSeries({range: '24h'}).catch(() => null);
        if (active) setHashrate((ps?.points || []).map((p: any) => ({ts: p.ts, hashrate: Number(p.units) || 0})));
        return;
      }
      const hr = await getPoolHashrate(String(chartSymbol), {range: '24h'}).catch(() => null);
      if (active) setHashrate(hr?.points || []);
    };
    loadChart();
    const id = setInterval(loadChart, 30000);
    return () => { active = false; clearInterval(id); };
  }, [chartSymbol, poiModeEarly]);

  useEffect(() => {
    try {
      const saved = localStorage.getItem('phantomx-miner-wallet');
      if (saved) { setMinerInput(saved); setMinerAddress(saved); }
    } catch { /* storage may be disabled */ }
  }, []);

  const loadMinerWallet = useCallback(async (address: string, symbol: string) => {
    if (!address || !symbol) return;
    try {
      const data = await getPoolWallet(symbol, address);
      setMinerWallet(data?.wallet || null);
      setMinerError(null);
    } catch (e: any) {
      setMinerWallet(null);
      setMinerError(e?.message || 'No public wallet data found');
    }
  }, []);

  useEffect(() => {
    if (!minerAddress || !chartSymbol) return;
    const symbol = String(chartSymbol);
    void loadMinerWallet(minerAddress, symbol);
    const id = setInterval(() => {
      if (typeof document !== 'undefined' && !document.hidden) void loadMinerWallet(minerAddress, symbol);
    }, 15000);
    return () => clearInterval(id);
  }, [minerAddress, chartSymbol, loadMinerWallet]);

  function submitMinerWallet(e: React.FormEvent) {
    e.preventDefault();
    const address = minerInput.trim();
    setMinerAddress(address);
    try {
      if (address) localStorage.setItem('phantomx-miner-wallet', address);
      else localStorage.removeItem('phantomx-miner-wallet');
    } catch { /* storage may be disabled */ }
  }

  const minerNum = (value: any) => value != null && Number.isFinite(Number(value)) ? fmtNum(Number(value), 0) : 'Not Available';
  const minerAmount = (value: any) => value != null && Number.isFinite(Number(value)) ? fmtCoinAmount(Number(value)) : 'Not Available';

  const coins = configured;
  const pool = status?.pool || {};
  const overview = status?.overview || {};
  const pub = status?.public || {};
  const activeMiners = overview.miners ?? pool.miners ?? status?.pool?.active_miners ?? null;
  const activeWorkers = overview.workers ?? pool.workers ?? status?.pool?.active_workers ?? null;
  // null must stay null: the UI renders N/A instead of a misleading 0 H/s.
  const poolHashrate = pool.hashrate ?? overview.hashrate ?? null;
  const blocksFound = overview.blocksFound ?? overview.blocks_found ?? pool.blocks_found ?? null;
  const blocksFound24h = overview.blocks_found_24h ?? status?.blocks_found_24h ?? pool.blocks_found_24h ?? null;
  const accepted = overview.accepted ?? overview.valid_shares_24h ?? pool.valid_shares ?? null;
  const rejected = overview.rejected ?? overview.invalid_shares_24h ?? pool.invalid_shares ?? null;
  const stale = overview.stale ?? overview.stale_shares_24h ?? pool.stale_shares ?? null;
  const supportedCoins = coins.filter((c) => c.enabled !== false).length;
  const totalCoins = coins.length;
  const primaryCoin = configured.find((c: any) => c.primary) || configured[0];
  const poolFee = primaryCoin?.pool_fee ?? primaryCoin?.fee_percent ?? primaryCoin?.fee ?? null;
  const luck = status?.pool_luck || {};
  const rewards = status?.estimated_rewards || {};
  const luckOk = luck.status === 'ok' && luck.value != null;
  const rewardOk = rewards.status === 'ok' && rewards.per_day != null;
  const rewardSymbol = rewards.coin_symbol || primaryCoin?.symbol || '';
  const rewardDetail = rewardOk
    ? rewards.scheme === 'SOLO'
      ? `Solo probability · per block ${fmtCoinAmount(rewards.per_block)}${rewardSymbol ? ` ${rewardSymbol}` : ''} · ${rewards.probability_capped ? 'capped at 100% · ' : ''}not guaranteed`
      : `${rewards.scheme || 'PROP'} · per block ${fmtCoinAmount(rewards.per_block)}${rewardSymbol ? ` ${rewardSymbol}` : ''} · fee ${fmtPercent(rewards.fee_percent)}`
    : (rewards.reason || 'Waiting for backend reward data');
  const endpoint = status?.stratum_endpoint || null;
  const dashboardUrls = (status?.dashboard_urls || []).filter((u: string) => !/127\.0\.0\.1|localhost/i.test(u));
  const poiMode = status ? status.mode === 'proof_of_internet' : true;
  const poi = status?.poi || {};
  const poiTotals = poi?.totals || {};
  const poolSize = status?.pool_size || {};
  const poolSizeBytes = poolSize.pool_size_bytes != null ? poolSize.pool_size_bytes : (pool.pool_size_bytes ?? null);
  // PoI replaces PoW hashrate with three rolling-window contribution metrics.
  // Null stays null so the UI shows N/A instead of a fabricated zero rate.
  const poiRate = status?.poi_rate ?? null;
  const networkPoiRate = status?.network_poi_rate ?? null;
  const networkPoiTarget = status?.network_poi_target ?? null;
  const net = status?.network || {};
  // Display-only Core value. The pool never computes this ratio locally.
  const poiDifficulty = status?.poi_difficulty_display ?? 'Not Available';
  const netConnections = net.connections ?? net.peer_count ?? null;
  const daemonVersion = net.subversion || net.daemon_version || null;
  const blockRewardAtoms = net.block_reward_atoms ?? null;
  const targetIntervalSec = status?.poi_rate_stats?.target_block_interval_seconds ?? 60;
  const netShare = networkPoiRate != null && Number(networkPoiRate) > 0 && poiRate != null
    ? (Number(poiRate) / Number(networkPoiRate)) * 100
    : null;
  const ttfSeconds = poiRate != null && Number(poiRate) > 0
    ? Number(targetIntervalSec) / Number(poiRate)
    : null;
  const effort = status?.effort || {};
  const effortPercent = effort.current_percent != null && Number.isFinite(Number(effort.current_percent))
    ? `${fmtNum(Number(effort.current_percent), 1)} %`
    : 'Not Available';
  const effortNote = effort.target_block_interval_seconds != null
    ? `Target ${fmtNum(Number(effort.target_block_interval_seconds), 0)} s · since block ${effort.last_block_height != null ? fmtNum(Number(effort.last_block_height), 0) : 'N/A'}`
    : (effort.reason || 'Waiting for a finalized pool block');
  const nextPaymentAt = payoutState?.schedule?.next_payment_at || payoutState?.next_payment_at || null;
  const nextPaymentValue = nextPaymentAt ? fmtDate(new Date(nextPaymentAt).getTime()) : 'Not Available';
  const nextPaymentMinutes = payoutState?.schedule?.interval_minutes;
  const payoutFeeTier = payoutState?.fee_tier || payoutState?.schedule?.fee_tier || null;
  const payoutFeeNote = payoutFeeTier
    ? ` · ${fmtNum(Number(payoutFeeTier.confirmation_target), 0)} conf fee ${fmtCoinAmount(payoutFeeTier.fee)}`
    : '';
  const nextPaymentNote = nextPaymentAt
    ? `Every ${nextPaymentMinutes != null ? fmtNum(Number(nextPaymentMinutes), 0) : '10'} minutes · one sendmany batch${payoutFeeNote}`
    : 'No payout cycle recorded yet';
  const poiWorkerRows = Array.isArray(poi?.workers) ? poi.workers : [];
  const workersTotal = poiWorkerRows.reduce((sum: number, w: any) => sum + Number(w.c || 0), 0);
  const workersOnline = poiWorkerRows.reduce((sum: number, w: any) => sum + Number(w.active || 0), 0);
  const workersOffline = Math.max(0, workersTotal - workersOnline);

  const health = [
    poiMode
      ? { label: 'PoI API', value: status?.dashboard?.ok === true ? 'online' : 'unknown', icon: <Server size={14} /> }
      : { label: 'Stratum', value: status?.stratum?.ok === true ? 'online' : status?.stratum?.ok === false ? 'offline' : 'unknown', icon: <Server size={14} /> },
    { label: 'RPC / Node', value: status?.rpc?.ok === true ? 'online' : status?.rpc?.ok === false ? 'offline' : 'unknown', icon: <Wifi size={14} /> },
    poiMode
      ? { label: 'PoI Ledger', value: status?.poi ? 'online' : 'unknown', icon: <Cpu size={14} /> }
      : { label: 'Algorithm', value: status?.algorithmReady === true ? 'online' : status?.algorithmReady === false ? 'offline' : 'unknown', icon: <Cpu size={14} /> },
    { label: 'Realtime', value: connection === 'live' ? 'online' : connection === 'reconnecting' ? 'warning' : 'unknown', icon: <Activity size={14} /> },
  ];

  return (
    <div className="space-y-6 md:space-y-8">
      <PageHeader
        eyebrow="PhantomX Ecosystem"
        title="PhantomX Mining Pool"
        description={poiMode
          ? "Proof of Internet pool dashboard. Validated internet contributions (bandwidth, uptime, latency, relay) become work units per epoch; no PoW hashrate."
          : "PhantomX Pool — single-coin PHX Proof of Internet dashboard. Verified contribution, finalized blocks, and transparent payouts."}
        actions={
          <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto">
            <LiveStatusPill connection={connection} lastUpdate={lastUpdate} />
            <Link href="/getting-started" className="px-btn-primary">Getting Started <ArrowRight size={16} /></Link>
          </div>
        }
      />

      <ErrorBanner message={error} />

      {!poiMode ? (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 2xl:grid-cols-7">
        <>
        <StatCard label="Total Pool Hashrate" value={<LiveValue value={poolHashrate}>{fmtHashrate(poolHashrate)}</LiveValue>} sub="Primary/runtime pool" icon={<Activity size={18} />} tone="primary" />
        <StatCard label="Active Miners" value={<LiveValue value={activeMiners}>{activeMiners != null ? fmtNum(activeMiners, 0) : 'N/A'}</LiveValue>} sub="Online miners (24h activity)" icon={<Users size={18} />} tone="success" />
        <StatCard label="Total Workers" value={<LiveValue value={activeWorkers}>{activeWorkers != null ? fmtNum(activeWorkers, 0) : 'N/A'}</LiveValue>} sub="Active worker connections" icon={<Cpu size={18} />} tone="purple" />
        <StatCard label="Blocks Found" value={<LiveValue value={blocksFound}>{blocksFound != null ? fmtNum(blocksFound, 0) : 'N/A'}</LiveValue>} sub="Accepted pool blocks only" icon={<Boxes size={18} />} tone="warning" />
        <StatCard label="Block Height" value={<LiveValue value={status?.network?.height}>{status?.network?.height != null ? fmtNum(status.network.height, 0) : 'N/A'}</LiveValue>} sub="Current node tip" icon={<Activity size={18} />} />
        <StatCard
          label="Network Difficulty"
          value={
            <LiveValue value={status?.network?.difficulty}>
              <span className="block break-all tabular-nums text-base md:text-lg">
                {status?.network?.difficulty != null ? fmtNum(status.network.difficulty, 4) : 'N/A'}
              </span>
            </LiveValue>
          }
          sub="Current node difficulty"
          icon={<Gauge size={18} />}
        />
        </>
      </div>
      ) : null}

      {!poiMode ? (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 2xl:grid-cols-8">
        <>
        <StatCard
          label="Network Hashrate"
          className="min-w-0 xl:col-span-2 2xl:col-span-2"
          value={<LiveValue value={status?.network_hashrate}>{fmtHashrate(status?.network_hashrate)}</LiveValue>}
          sub="Node getnetworkhashps (120 blocks)"
          icon={<Activity size={18} />}
        />
        <StatCard
          label="Shares / Second"
          className="min-w-0 xl:col-span-2 2xl:col-span-2"
          value={<LiveValue value={pool.shares_per_second}>{pool.shares_per_second != null ? fmtNum(pool.shares_per_second, 4) : 'N/A'}</LiveValue>}
          sub="Valid shares, 24h average"
          icon={<TrendingUp size={18} />}
        />
        <StatCard
          label="Pool Fee"
          className="min-w-0"
          value={poolFee != null ? fmtPercent(poolFee) : 'N/A'}
          sub="Effective fee for active coin"
          icon={<Percent size={18} />}
        />
        <StatCard
          label="Pool Luck"
          className="min-w-0"
          value={
            <LiveValue value={luck.value}>
              <span className="block break-all tabular-nums text-base md:text-lg">
                {luckOk ? fmtPercent(luck.value) : (luck.status || 'Waiting for data')}
              </span>
            </LiveValue>
          }
          sub={luckOk
            ? `${luck.category || 'Normal'} · ${fmtNum(luck.rounds, 0)} round${Number(luck.rounds) === 1 ? '' : 's'}`
            : (luck.reason || 'Waiting for backend share data')}
          icon={<Gauge size={18} />}
          tone={luckOk && luck.category === 'Above Expected' ? 'success' : luckOk && luck.category === 'Below Expected' ? 'warning' : 'default'}
        />
        <StatCard
          label="Est. Rewards"
          className="min-w-0 sm:col-span-2 xl:col-span-2 2xl:col-span-2"
          value={
            <LiveValue value={rewards.per_day}>
              <span className="block break-all tabular-nums text-base md:text-lg">
                {rewardOk ? `${fmtCoinAmountShort(rewards.per_day)}${rewardSymbol ? ` ${rewardSymbol}/day` : ''}` : (rewards.status || 'Waiting for data')}
              </span>
            </LiveValue>
          }
          sub={rewardDetail}
          icon={<Clock size={18} />}
        />
        </>
      </div>
      ) : null}

      {poiMode ? (
        <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-3">
          <Card className="flex h-full min-w-0 flex-col overflow-hidden">
            <CardHeader><CardTitle className="text-[15px] font-bold tracking-tight">Network</CardTitle></CardHeader>
            <CardContent className="flex-1 p-5">
              <StatusRow tkey="blockHeight" id="statsNetBlocks" icon={<Boxes size={14} />} label="Block Height" value={net.height != null ? fmtNum(net.height, 0) : 'Not Available'} />
              <div className="hidden" aria-hidden="true">
                <StatusRow tkey="hashrate" id="statsNetHr" icon={<Activity size={14} />} label="Hashrate" value="Not Available" />
              </div>
              {/* Qt-only capacity/measurement views. Kept in the DOM with their
                  public IDs and translation keys, but hidden on this dashboard. */}
              <div className="hidden" aria-hidden="true" data-qt-only="true">
                <StatusRow tkey="poiThreshold" id="statsNetPoiThreshold" icon={<Gauge size={14} />} label="PoI Threshold" value="Not Available" note="No protocol threshold is defined; declared capacity is configuration only" />
                <StatusRow tkey="poiMeasuredDownload" id="statsNetMeasuredDownload" icon={<Activity size={14} />} label="Measured Download" value={status?.poi_measured_download_bytes_per_sec != null ? `${fmtBytes(status.poi_measured_download_bytes_per_sec, 3)}/s` : 'Not Available'} note="Verified pool-observed throughput" />
                <StatusRow tkey="poiMeasuredUpload" id="statsNetMeasuredUpload" icon={<Activity size={14} />} label="Measured Upload" value={status?.poi_measured_upload_bytes_per_sec != null ? `${fmtBytes(status.poi_measured_upload_bytes_per_sec, 3)}/s` : 'Not Available'} note="Verified pool-observed throughput" />
                <StatusRow tkey="poiCapacityCheck" id="statsNetCapacityCheck" icon={<Gauge size={14} />} label="Capacity Check" value={status?.poi_capacity_check || 'Not Available'} note={status?.poi_capacity_warning || (status?.poi_capacity_check === 'matched' ? 'Declared capacity matches verified throughput' : 'Verified throughput is authoritative; rewards are unchanged')} />
              </div>
              <StatusRow
                tkey="networkDifficulty"
                id="statsNetD"
                icon={<Gauge size={14} />}
                label="PoI Difficulty"
                value={poiDifficulty}
                note={status?.poi_difficulty_availability === 'available'
                  ? 'Core pacing ratio; not a PoW hash target'
                  : (status?.poi_difficulty_reason || undefined)}
              />
              <StatusRow tkey="nodes" id="statsNetNodes" icon={<Users size={14} />} label="Nodes connected" value={netConnections != null ? fmtNum(netConnections, 0) : 'Not Available'} />
              <StatusRow tkey="daemonVersion" id="statsNetV" icon={<Server size={14} />} label="Daemon version" value={daemonVersion || 'Not Available'} />
              <StatusRow tkey="blockReward" id="statsNetR" icon={<Coins size={14} />} label="Block reward" value={blockRewardAtoms != null ? `${fmtNum(blockRewardAtoms, 0)} atoms` : 'Not Available'} />
              <StatusRow tkey="blockNetAge" id="statsNetT" icon={<Clock size={14} />} label="Last block found" value={(() => { const ts = status?.last_block_found?.ts ?? status?.last_block_found?.time ?? (net.blocktime != null ? Number(net.blocktime) * 1000 : null); return ts != null ? fmtAgo(ts) : 'Awaiting block'; })()} />
              <StatusRow tkey="netShare" id="statsPoolShare" icon={<TrendingUp size={14} />} label="Net share" value={netShare != null ? `${fmtNum(netShare, 2)} %` : 'Not Available'} />
              <StatusRow tkey="finality" id="statsFinality" icon={<Activity size={14} />} label="Finality" value={net.finality_status || 'Not Available'} note={net.finalized_height != null ? `height ${fmtNum(net.finalized_height, 0)}` : undefined} />
              <StatusRow tkey="price" id="priceCoin" icon={<Percent size={14} />} label="Price" value="Not Available" note="coingecko · no feed configured" />
            </CardContent>
          </Card>

          <Card className="flex h-full min-w-0 flex-col overflow-hidden">
            <CardHeader><CardTitle className="text-[15px] font-bold tracking-tight">Pool — PhantomX</CardTitle></CardHeader>
            <CardContent className="flex-1 p-5">
              <StatusRow tkey="miners" id="statsPoolMc" icon={<Users size={14} />} label="Miners" value={poi?.totals?.workers != null ? fmtNum(poi.totals.workers, 0) : 'Not Available'} />
              <StatusRow tkey="Workers" id="statsPoolWc" icon={<Cpu size={14} />} label="Workers" value={`${fmtNum(workersOnline, 0)} / ${fmtNum(workersOffline, 0)}`} note="online / offline" />
              <StatusRow tkey="poiPower" id="statsNetPoiPower" icon={<Gauge size={14} />} label="PoI Power" value={status?.poi_power_display && status.poi_power_display !== 'not_available' ? status.poi_power_display : (status?.poi_power_bytes_per_sec != null ? `${fmtBytes(status.poi_power_bytes_per_sec, 3)}/s` : 'Not Available')} note="Aggregate verified pool-observed throughput of active workers" />
              <div className="hidden" aria-hidden="true">
                <StatusRow tkey="hashrate" id="statsPoolHr" icon={<Activity size={14} />} label="Hashrate" value="Not Available" />
                <StatusRow tkey="avgHR" id="statsPoolAvgHr" icon={<Activity size={14} />} label="Hashrate avg" value="Not Available" />
              </div>
              <StatusRow tkey="currentEffort" id="statsPoolE24" icon={<Gauge size={14} />} label="Current Effort" value={<span className="rounded bg-px-bg2 px-2 py-0.5 text-xs font-semibold text-px-ink">{effortPercent}</span>} note={effortNote} />
              <StatusRow tkey="blocks24" id="statsPoolB24" icon={<Boxes size={14} />} label="Blocks 24h" value={blocksFound24h != null ? fmtNum(blocksFound24h, 0) : 'Not Available'} />
              <StatusRow tkey="TTF" id="TTF" icon={<Clock size={14} />} label="TTF, minutes" value={ttfSeconds != null ? fmtNum(ttfSeconds / 60, 2) : 'Not Available'} />
              <StatusRow tkey="nextPay" id="nextPay" icon={<Clock size={14} />} label="Next payment" value={nextPaymentValue} note={nextPaymentNote} />
              <StatusRow tkey="health" id="health" icon={<Server size={14} />} label="Health" value={status?.rpc?.ok && status?.dashboard?.ok ? 'online' : 'offline'} note="PoI API / RPC" />
            </CardContent>
          </Card>

          <Card className="flex h-full min-w-0 flex-col overflow-hidden">
            <CardHeader><CardTitle className="text-[15px] font-bold tracking-tight">Miner (PoI)</CardTitle></CardHeader>
            <CardContent className="flex-1 p-5">
              <form onSubmit={submitMinerWallet} className="mb-3 flex min-w-0 flex-col gap-2">
                <label htmlFor="minerWalletInput" className="text-[11px] font-medium uppercase tracking-wide text-px-muted">Wallet address</label>
                <div className="flex min-w-0 gap-2">
                  <input
                    id="minerWalletInput"
                    className="px-input min-w-0 flex-1 font-mono text-xs"
                    placeholder="Enter a pool wallet address"
                    aria-label="Wallet address"
                    value={minerInput}
                    onChange={(e) => setMinerInput(e.target.value)}
                  />
                  <button type="submit" className="px-btn-primary !px-3 !py-1.5 !text-xs shrink-0">Show</button>
                </div>
                <div className="break-all text-[11px] text-px-muted">
                  {minerError ? minerError : minerWallet
                    ? `Showing pool data for ${minerWallet.address || minerAddress}`
                    : 'Enter a wallet address to show its pool accounting.'}
                </div>
              </form>
              <div className="hidden" aria-hidden="true">
                <StatusRow tkey="hashrate" id="statsMinerHr" icon={<Activity size={14} />} label="Hashrate" value="no miner" />
                <StatusRow tkey="avgHR" id="statsMinerAvgHr" icon={<Activity size={14} />} label="Hashrate avg" value="no miner" />
              </div>
              <StatusRow tkey="Workers" id="statsMinerWc" icon={<Cpu size={14} />} label="Workers" value={minerWallet ? `${minerNum(minerWallet.workers_online)} / ${minerNum(minerWallet.workers_count)}` : 'no miner'} note={minerWallet ? 'online / total' : undefined} />
              <StatusRow
                tkey="immature" id="statsTotalImmature" icon={<Coins size={14} />} label="Immature"
                value={minerWallet ? minerAmount(minerWallet.immature_balance) : 'no miner'}
                note={minerWallet ? (minerWallet.immature_note || 'Immature rewards are unavailable') : undefined}
              />
              {minerWallet && minerWallet.pending_balance_availability !== 'available' ? (
                <div className="hidden" data-qt-only="true" aria-hidden="true">
                  <StatusRow tkey="balance" id="statsTotalBal" icon={<Coins size={14} />} label="Balance" value="not_available" />
                </div>
              ) : (
                <StatusRow
                  tkey="balance" id="statsTotalBal" icon={<Coins size={14} />} label="Balance"
                  value={minerWallet ? minerAmount(minerWallet.pending_balance) : 'no miner'}
                  note={minerWallet && minerWallet.pending_balance_availability === 'available'
                    ? `Pending / unpaid · ${minerWallet.pending_balance_as_of ? fmtDate(new Date(minerWallet.pending_balance_as_of).getTime()) : 'latest payout cycle'}`
                    : undefined}
                />
              )}
              <StatusRow
                tkey="paid" id="statsTotalPaid" icon={<Coins size={14} />} label="Paid"
                value={minerWallet ? minerAmount(minerWallet.paid) : 'no miner'}
                note={minerWallet ? (minerWallet.paid_availability === 'available'
                  ? 'Sum of recorded successful sendmany payments'
                  : 'No recorded payment ledger') : undefined}
              />
              <StatusRow tkey="shares" id="statsTotalShares" icon={<Boxes size={14} />} label="Shares" value={minerWallet ? minerNum(minerWallet.valid_shares) : 'no miner'} note={minerWallet ? (minerWallet.poi_mode ? 'Accepted PoI contribution shares' : 'Accepted shares') : undefined} />
              <div className="hidden" data-qt-only="true" aria-hidden="true">
                <StatusRow tkey="blocksFound" id="statsBlocksFound" icon={<Boxes size={14} />} label="Solo blocks found" value={minerWallet ? minerNum(minerWallet.blocks_found) : 'no miner'} />
              </div>
              <div className="hidden" aria-hidden="true">
                <StatusRow tkey="estimateDay" id="estimateDay" label="income forecast" value="no miner" />
                <StatusRow tkey="estimateDay2" id="estimateDay2" label="Revenue forecasting based on" value="Not Available" />
                <StatusRow tkey="estimateDay3" id="statsTotalCoins" label="coin spec" value="no miner" />
                <StatusRow tkey="estimateDay6" id="statsTotalCoins20" label="last 20 blocks" value="Not Available" />
                <StatusRow tkey="estimateDay5" id="statsTotalCoins50" label="last 50 blocks" value="Not Available" />
                <StatusRow tkey="estimateDay4" id="statsTotalCoins100" label="last 100 blocks" value="Not Available" />
                <StatusRow tkey="estimateDay7" id="estimateDay7" label="all forecasts lie" value="Not Available" />
              </div>
            </CardContent>
          </Card>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Card className="xl:col-span-2">
          <CardHeader>
            <div>
              <CardTitle>{poiMode ? 'PoI Contribution Activity (24h)' : 'Pool Hashrate (24h)'}</CardTitle>
              <div className="mt-1 text-xs text-px-muted">{poiMode ? 'Internet/pool contribution activity. The PoW hashrate chart is not used in Proof of Internet mode.' : 'Real-time aggregated pool hashrate from backend statistics'}</div>
            </div>
            <Link href="/blocks" className="px-btn-ghost !px-3 !py-1.5 text-xs">{poiMode ? 'PoI Stats' : 'Block Explorer'} <ArrowRight size={14} /></Link>
          </CardHeader>
          <CardContent>
            <HashrateChart
              data={hashrate}
              height={300}
              rangeHint="24h"
              color={poiMode ? '#22C55E' : undefined}
              valueLabel={poiMode ? 'Units' : 'Hashrate'}
              formatValue={poiMode ? (v) => `${fmtNum(v, 2)} u` : undefined}
              emptyTitle={poiMode ? 'No PoI activity yet' : undefined}
              emptyDescription={poiMode
                ? 'Internet contributions (bandwidth, uptime, latency, relay) will appear here after a worker submits an evidence share.'
                : undefined}
            />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div>
              <CardTitle>Pool Status & Connectivity</CardTitle>
              <div className="mt-1 text-xs text-px-muted">Live service health and connection details</div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              {health.map((h) => (
                <div key={h.label} className="flex items-center justify-between rounded-xl border border-px-line/70 bg-px-bg2/40 px-3 py-2.5">
                  <div className="flex items-center gap-2 text-sm text-px-ink/90"><span className="text-px-muted">{h.icon}</span>{h.label}</div>
                  <StatusBadge status={h.value} />
                </div>
              ))}
            </div>
            <div className="rounded-xl border border-px-line/70 bg-px-bg2/40 p-3">
              <div className="text-xs font-medium uppercase tracking-wide text-px-muted">{poiMode ? 'PoI Worker API' : 'Stratum Endpoint'}</div>
              <div className="mt-1 break-all font-mono text-sm text-px-ink">{poiMode ? 'POST /api/poi/register · POST /api/poi/submit' : (endpoint || 'N/A')}</div>
            </div>
            <div className="rounded-xl border border-px-line/70 bg-px-bg2/40 p-3">
              <div className="text-xs font-medium uppercase tracking-wide text-px-muted">Dashboard access (public / LAN)</div>
              <div className="mt-1 break-all text-sm text-px-ink">
                {dashboardUrls.length ? dashboardUrls.join(', ') : 'N/A'}
              </div>
              <div className="mt-1 text-[11px] text-px-muted">Do not use 127.0.0.1 from another device. Ensure firewall allows dashboard/stratum ports.</div>
            </div>
            <div className="grid grid-cols-2 gap-2 text-sm">
              {!poiMode ? (
                <>
                  <div className="rounded-xl border border-px-line/70 bg-px-bg2/40 p-3"><div className="text-[11px] uppercase tracking-wide text-px-muted">Accepted Shares</div><div className="mt-1 font-semibold"><LiveValue value={accepted}>{accepted != null ? fmtNum(accepted, 0) : 'N/A'}</LiveValue></div></div>
                  <div className="rounded-xl border border-px-line/70 bg-px-bg2/40 p-3"><div className="text-[11px] uppercase tracking-wide text-px-muted">Rejected / Stale</div><div className="mt-1 font-semibold"><LiveValue value={rejected}>{rejected != null ? fmtNum(rejected, 0) : 'N/A'}</LiveValue> / <LiveValue value={stale}>{stale != null ? fmtNum(stale, 0) : 'N/A'}</LiveValue></div></div>
                </>
              ) : null}
              {!poiMode ? (
                <div className="rounded-xl border border-px-line/70 bg-px-bg2/40 p-3 col-span-2"><div className="text-[11px] uppercase tracking-wide text-px-muted">Pool Uptime</div><div className="mt-1 font-semibold">{status?.uptimeSec != null ? fmtDuration(status.uptimeSec) : 'N/A'}</div></div>
              ) : null}
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
