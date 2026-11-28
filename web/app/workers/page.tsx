'use client';

import { Suspense, useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Cpu, RefreshCw } from 'lucide-react';
import {
  PageHeader, Card, CardHeader, CardTitle, CardContent, EmptyState, StatusBadge, LiveValue,
  LiveStatusPill, ErrorBanner, Pagination, CoinSelect, SearchField, TableScroll, SkeletonRows,
} from '@/components/ui';
import { getCoins, getWorkers, getPoolWorkers } from '@/lib/api';
import { useLiveStatus } from '@/lib/hooks';
import { fmtHashrate, fmtNum, fmtAgo } from '@/lib/format';

function WorkersContent() {
  const search = useSearchParams();
  const coinFromQuery = (search.get('coin') || '').toUpperCase();
  const [coins, setCoins] = useState<any[]>([]);
  const [symbol, setSymbol] = useState(coinFromQuery);
  const [q, setQ] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const {status, connection, lastUpdate} = useLiveStatus(10000);
  const poiMode = status ? status.mode === 'proof_of_internet' : true;
  const limit = 50;

  useEffect(() => {
    (async () => {
      try {
        const c = await getCoins();
        const list = c?.coins || [];
        setCoins(list);
        if (!symbol) {
          const primary = list.find((x: any) => x.primary) || list.find((x: any) => x.enabled !== false) || list[0];
          if (primary?.symbol) setSymbol(String(primary.symbol));
        }
      } catch (e: any) {
        setError(e?.message || 'Failed to load coin list');
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      setError(null);
      let res: any = null;
      if (symbol) {
        res = await getPoolWorkers(symbol, { limit, offset, q, status: statusFilter || undefined }).catch(() => null);
      }
      if (!res) {
        res = await getWorkers({ limit, offset, q }).catch((e) => { throw e; });
      }
      setRows(res?.workers || []);
      setTotal(res?.total ?? (res?.workers || []).length ?? 0);
    } catch (e: any) {
      setError(e?.message || 'Worker information unavailable');
    } finally {
      setLoading(false);
    }
  }, [symbol, offset, q, statusFilter]);

  useEffect(() => { setOffset(0); }, [symbol, q, statusFilter]);
  useEffect(() => { void load(); }, [load]);

  // Silent refresh keeps hashrates/share counters current without replacing
  // the DOM with skeletons or moving the user's scroll position.
  useEffect(() => {
    const id = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void load(true);
    }, 15000);
    return () => clearInterval(id);
  }, [load]);

  const page = Math.floor(offset / limit) + 1;
  const pages = Math.max(1, Math.ceil(total / limit));

  return (
    <div className="space-y-6 md:space-y-8">
      <PageHeader
        eyebrow="PhantomX Mining Pool"
        title="Workers Monitoring"
        description={poiMode
          ? 'Monitor registered Proof of Internet workers with real declared capacity, accepted contribution shares, units, and BFT-finalized block activity. Hashrate is not applicable to PoI.'
          : 'Monitor connected workers with real-time status, hashrate, and share statistics. Search, filter, and paginate across workers.'}
        actions={
          <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto">
            <LiveStatusPill connection={connection} lastUpdate={lastUpdate} />
            <button onClick={() => void load()} className="px-btn-secondary"><RefreshCw size={16} /> Refresh</button>
          </div>
        }
      />

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Cpu size={18} className="text-px-primary" /> Worker List</CardTitle>
          <div className="text-xs text-px-muted">{fmtNum(total, 0)} total workers</div>
        </CardHeader>
        <CardContent className="space-y-4">
          <ErrorBanner message={error} />
          <div className="grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,220px)_minmax(0,1fr)_minmax(0,180px)]">
            <CoinSelect coins={coins} value={symbol} onChange={setSymbol} />
            <SearchField value={q} onChange={setQ} placeholder="Search by wallet, worker, or address..." />
            <label className="block min-w-0">
              <span className="sr-only">Worker status</span>
              <select className="px-select w-full min-w-0" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} aria-label="Worker status">
                <option value="">All statuses</option>
                <option value="online">Online</option>
                <option value="offline">Offline</option>
              </select>
            </label>
          </div>

          <TableScroll label="Worker list">
            {loading ? (
              <SkeletonRows />
            ) : rows.length ? (
              <table className="px-table min-w-[980px]">
                <thead>
                  {poiMode ? (
                    <tr><th>Worker</th><th>Reward address</th><th>Role</th><th>Status</th><th>Declared capacity</th><th>Contributions</th><th>Units</th><th>Last Finalized Block</th></tr>
                  ) : (
                    <tr><th>Worker</th><th>Wallet</th><th>Coin</th><th>Status</th><th>Hashrate</th><th>Avg 24h</th><th>Valid</th><th>Invalid</th><th>Stale</th><th>Last Block Found</th></tr>
                  )}
                </thead>
                <tbody>
                  {rows.map((w: any, i: number) => (
                    <tr key={(w.worker_label || w.worker || '') + i}>
                      <td className="font-mono text-xs">{w.worker_label || w.worker || '(default)'}</td>
                      <td className="font-mono text-xs">{w.wallet || w.address || w.address_masked || 'N/A'}</td>
                      {poiMode ? (
                        <>
                          <td className="text-xs text-px-muted">{w.role || 'poi_worker'}</td>
                          <td><StatusBadge status={w.status || 'unknown'} /></td>
                          <td className="text-xs text-px-ink">{w.declared_capacity_display || 'Not Available'}</td>
                          <td><LiveValue value={w.valid_shares}>{fmtNum(w.valid_shares, 0)}</LiveValue></td>
                          <td><LiveValue value={w.units}>{w.units != null ? fmtNum(w.units, 0) : 'N/A'}</LiveValue></td>
                          <td className="text-xs text-px-muted"><LiveValue value={w.last_block_found}>{w.last_block_found ? fmtAgo(w.last_block_found) : 'N/A'}</LiveValue></td>
                        </>
                      ) : (
                        <>
                          <td>{w.coin_symbol || symbol || 'N/A'}</td>
                          <td><StatusBadge status={w.status || 'unknown'} /></td>
                          <td><LiveValue value={w.hashrate}>{fmtHashrate(w.hashrate)}</LiveValue></td>
                          <td><LiveValue value={w.hashrate_avg_24h}>{fmtHashrate(w.hashrate_avg_24h)}</LiveValue></td>
                          <td><LiveValue value={w.valid_shares}>{w.valid_shares != null ? fmtNum(w.valid_shares, 0) : 'N/A'}</LiveValue></td>
                          <td><LiveValue value={w.invalid_shares}>{w.invalid_shares != null ? fmtNum(w.invalid_shares, 0) : 'N/A'}</LiveValue></td>
                          <td><LiveValue value={w.stale_shares}>{w.stale_shares != null ? fmtNum(w.stale_shares, 0) : 'N/A'}</LiveValue></td>
                          <td className="text-xs text-px-muted"><LiveValue value={w.last_block_found}>{w.last_block_found ? fmtAgo(w.last_block_found) : 'N/A'}</LiveValue></td>
                        </>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <div className="p-5"><EmptyState title="No workers found" description="Workers will appear here when miners connect to the pool." icon={<Cpu size={24} />} /></div>
            )}
          </TableScroll>

          <Pagination page={page} pages={pages} total={total} onPrev={() => setOffset(Math.max(0, offset - limit))} onNext={() => setOffset(offset + limit)} />
        </CardContent>
      </Card>
    </div>
  );
}

export default function WorkersPage() {
  return (
    <Suspense fallback={<div className="p-8 text-sm text-px-muted">Loading workers...</div>}>
      <WorkersContent />
    </Suspense>
  );
}
