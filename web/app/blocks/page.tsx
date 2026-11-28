'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Boxes, RefreshCw } from 'lucide-react';
import { PageHeader, Card, CardHeader, CardTitle, CardContent, EmptyState, StatusBadge, LiveValue, LiveStatusPill, ErrorBanner, Pagination, CoinSelect, TableScroll, SkeletonRows } from '@/components/ui';
import { getCoins, getBlocks, getPoolBlocks } from '@/lib/api';
import { useLiveStatus } from '@/lib/hooks';
import { confirmationsAtHeight, fmtNum, fmtDate, shorten, fmtCoinAmount } from '@/lib/format';

export default function BlocksPage() {
  const [coins, setCoins] = useState<any[]>([]);
  const [symbol, setSymbol] = useState('');
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const {status, connection, lastUpdate} = useLiveStatus(10000);
  const poiMode = status ? status.mode === 'proof_of_internet' : true;
  const finalityStatus = status?.network?.finality_status;
  const finalizedHeight = status?.network?.finalized_height;
  const limit = 50;
  const seenLastBlock = useRef<string | null>(null);

  const liveHeight = status?.network?.height;
  const liveDifficulty = status?.network?.difficulty;
  const primarySymbol = status?.coin?.symbol ? String(status.coin.symbol).toUpperCase() : '';
  const isLiveCoin = !symbol || !primarySymbol || symbol.toUpperCase() === primarySymbol;

  useEffect(() => {
    (async () => {
      try {
        const c = await getCoins();
        const list = c?.coins || [];
        setCoins(list);
        const primary = list.find((x: any) => x.primary) || list.find((x: any) => x.enabled !== false) || list[0];
        if (primary?.symbol) setSymbol(String(primary.symbol));
      } catch {}
    })();
  }, []);

  // Only reload the table for navigation/manual refresh. Live ticks patch the
  // existing rows in place, so scrolling is never interrupted and the table
  // does not jump back to the top.
  const load = useCallback(async () => {
    setError(null);
    try {
      let res: any = null;
      if (symbol) res = await getPoolBlocks(symbol, { limit, offset }).catch((e) => { throw e; });
      if (!res) res = await getBlocks({ limit, offset }).catch(() => ({ blocks: [], total: 0 }));
      setRows(res?.blocks || []);
      setTotal(res?.total ?? (res?.blocks || []).length ?? 0);
    } catch (e: any) {
      setError(e?.message || 'Block information unavailable');
      setRows([]); setTotal(0);
    } finally {
      setLoading(false);
    }
  }, [symbol, offset]);

  useEffect(() => { setOffset(0); seenLastBlock.current = null; }, [symbol]);
  useEffect(() => { load(); }, [load]);

  // Add a freshly accepted block without re-fetching/replacing the table.
  useEffect(() => {
    const lb = status?.lastBlock;
    const hash = lb && (lb.hash || lb.powHash);
    if (!hash || !isLiveCoin || offset !== 0) return;
    if (seenLastBlock.current === hash) return;
    const first = seenLastBlock.current === null;
    seenLastBlock.current = hash;
    if (first) return;
    const already = rows.some((b: any) => (b.hash || b.powHash) === hash || (lb.height != null && b.height === lb.height));
    if (already) return;
    setRows(prev => [{...lb, status: 'accepted'}, ...prev].slice(0, limit));
    setTotal(t => (Number(t) || 0) + 1);
  // Only the block identity should trigger a prepend; `lb` is read from the
  // same snapshot and rows is intentionally excluded to avoid a loop.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status?.lastBlock?.hash, status?.lastBlock?.powHash, isLiveCoin, offset, rows]);

  // Confirmations track the live node tip: found at 1500, tip 1504 => 5.
  // Difficulty falls back to the live network difficulty when a block has no
  // per-block value stored.
  const displayRows = useMemo(() => rows.map((b: any) => {
    const liveConf = isLiveCoin ? confirmationsAtHeight(b.height, liveHeight) : 0;
    return {
      ...b,
      confirmations: liveConf > 0 ? liveConf : (b.confirmations != null ? b.confirmations : null),
      difficulty: b.difficulty != null ? b.difficulty : liveDifficulty,
    };
  }).sort((a: any, b: any) => (Number(b.height) || 0) - (Number(a.height) || 0) || (b.ts || 0) - (a.ts || 0)),
  [rows, liveHeight, liveDifficulty, isLiveCoin]);

  const page = Math.floor(offset / limit) + 1;
  const pages = Math.max(1, Math.ceil(total / limit));

  return (
    <div className="space-y-6 md:space-y-8">
      <PageHeader
        eyebrow="PhantomX Mining Pool"
        title="Block Explorer"
        description={poiMode
          ? 'Pool-authorized Proof of Internet blocks finalized by verifier/BFT attestations. Height, hash, reward split, contributor, and confirmations come from real node and pool data. Contributor is the pool POI reward address that receives the chain reward before the pool pays contributors.'
          : 'Blocks found by the pool. Height, hash, reward, finder, confirmations, and difficulty update live from the node tip.'}
        actions={
          <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto">
            <LiveStatusPill connection={connection} lastUpdate={lastUpdate} />
            <button onClick={() => void load()} className="px-btn-secondary"><RefreshCw size={16} /> Refresh</button>
          </div>
        }
      />

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Boxes size={18} className="text-px-primary" /> Blocks</CardTitle>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="text-xs text-px-muted">
              Tip <LiveValue value={liveHeight}>{liveHeight != null ? fmtNum(liveHeight, 0) : 'N/A'}</LiveValue>
              {poiMode ? (
                <>
                  {' · '}Finalized <LiveValue value={finalizedHeight}>{finalizedHeight != null ? fmtNum(finalizedHeight, 0) : 'N/A'}</LiveValue>
                  {' · '}Status <LiveValue value={finalityStatus}>{finalityStatus || 'N/A'}</LiveValue>
                </>
              ) : (
                <>
                  {' · '}Difficulty <LiveValue value={liveDifficulty}>{liveDifficulty != null ? fmtNum(liveDifficulty, 4) : 'N/A'}</LiveValue>
                </>
              )}
            </span>
            <CoinSelect coins={coins} value={symbol} onChange={setSymbol} />
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <ErrorBanner message={error} />
          <TableScroll label="Block list">
            {loading ? (
              <SkeletonRows />
            ) : displayRows.length ? (
                <table className="px-table min-w-[980px]">
                  <thead>
                    {poiMode ? (
                      <tr><th>Height</th><th>Hash</th><th>Reward</th><th>Contributor</th><th>Status</th><th>Confirmations</th><th>Finality</th><th>BFT role</th><th>Time</th></tr>
                    ) : (
                      <tr><th>Height</th><th>Hash</th><th>Reward</th><th>Finder</th><th>Status</th><th>Confirmations</th><th>Difficulty</th><th>Time</th></tr>
                    )}
                  </thead>
                  <tbody>
                    {displayRows.map((b: any, i: number) => (
                      <tr key={b.hash || b.powHash || b.height || i}>
                        <td className="font-mono">{fmtNum(b.height, 0)}</td>
                        <td className="font-mono text-xs">{b.hash || b.pow_hash ? shorten(b.hash || b.pow_hash, 12, 10) : 'N/A'}</td>
                        <td><LiveValue value={b.reward}>{b.reward != null ? fmtCoinAmount(b.reward) : 'N/A'}</LiveValue></td>
                        <td className="font-mono text-xs" title={poiMode ? (b.reward_address || b.pool_reward_address || b.address || '') : (b.finder || b.address || '')}>
                          {poiMode
                            ? (b.reward_address || b.pool_reward_address || b.address ? shorten(b.reward_address || b.pool_reward_address || b.address, 12, 10) : 'not_available')
                            : (b.finder || b.address ? shorten(b.finder || b.address, 10, 8) : 'not_available')}
                        </td>
                        <td><StatusBadge status={poiMode && b.finality_status ? b.finality_status : (b.status || 'found')} /></td>
                        <td><LiveValue value={b.confirmations}>{fmtNum(b.confirmations, 0)}</LiveValue></td>
                        {poiMode ? (
                          <td className="text-xs text-px-muted">{b.finality_status || 'N/A'}</td>
                        ) : (
                          <td><LiveValue value={b.difficulty}>{b.difficulty != null ? fmtNum(b.difficulty, 4) : 'N/A'}</LiveValue></td>
                        )}
                        {poiMode ? <td className="font-mono text-xs text-px-muted">{b.bft_role || 'N/A'}</td> : null}
                        <td className="text-xs text-px-muted">{fmtDate(b.ts || b.time || b.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
            ) : (
              <div className="p-5"><EmptyState title="No blocks available" description="Blocks found by the pool will appear here when block information is supported and publicly enabled." icon={<Boxes size={24} />} /></div>
            )}
          </TableScroll>

          <Pagination
            page={page} pages={pages} total={total}
            onPrev={() => setOffset(Math.max(0, offset - limit))}
            onNext={() => setOffset(offset + limit)}
          />
        </CardContent>
      </Card>
    </div>
  );
}
