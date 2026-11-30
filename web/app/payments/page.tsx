'use client';

import { useCallback, useEffect, useState } from 'react';
import { CreditCard, RefreshCw } from 'lucide-react';
import {
  PageHeader, Card, CardHeader, CardTitle, CardContent, EmptyState, StatusBadge,
  LiveStatusPill, ErrorBanner, Pagination, TableScroll, SkeletonRows,
} from '@/components/ui';
import { getPayments, getPayoutStatus } from '@/lib/api';
import { useLiveStatus } from '@/lib/hooks';
import { fmtCoinAmount, fmtDate, fmtNum, shorten } from '@/lib/format';

export default function PaymentsPage() {
  const [rows, setRows] = useState<any[]>([]);
  const [payoutState, setPayoutState] = useState<any>(null);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const {connection, lastUpdate, seq} = useLiveStatus(15000);
  const limit = 50;
  const defaultExplorerUrl = 'https://explorer.phantomx.biz.id';

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      setError(null);
      const status = await getPayoutStatus().catch(() => null);
      setPayoutState(status);
      // Audit attempts are prepended to the on-chain history, so shift the
      // database offset by their count to keep page boundaries exact.
      const dbOffset = Math.max(0, offset - (Array.isArray(status?.last_results) ? status.last_results.length : 0));
      const res = await getPayments({limit, offset: dbOffset});
      const dbPayments = Array.isArray(res?.payments) ? res.payments : [];
      // Failed payout attempts live in the payout engine's last_results audit
      // array, not in the on-chain payments table. Surface them on page 1 so
      // the audit trail is not silently empty after a cycle without a send.
      const auditRows = dbOffset === 0 && Array.isArray(status?.last_results)
        ? status.last_results.map((r: any) => ({
            ts: status?.last_run ? Date.parse(status.last_run) : Date.now(),
            address: r.address,
            amount: r.amount,
            status: r.status || 'failed',
            txid: r.txid || null,
            error: r.error,
            explorer_url: r.explorer_url,
          }))
        : [];
      const tsOf = (value: any) => {
        const parsed = typeof value === 'number' ? value : Date.parse(String(value || ''));
        return Number.isFinite(parsed) ? parsed : 0;
      };
      // A failed sendmany is recorded both in the payout audit and as a payment
      // row with no txid. Merge them by address/amount/cycle so the same real
      // attempt is not shown twice as "pending" and "failed".
      const mergeKey = (row: any) => {
        if (row.txid) return `tx:${row.txid}`;
        return `attempt:${row.address}|${Number(row.amount || 0).toFixed(8)}|${Math.floor(tsOf(row.ts) / 60000)}`;
      };
      const byKey = new Map<string, any>();
      for (const row of [...auditRows, ...dbPayments]) {
        const key = mergeKey(row);
        const previous = byKey.get(key);
        byKey.set(key, previous ? {...previous, ...row, error: row.error || previous.error} : row);
      }
      const merged = [...byKey.values()].sort((a, b) => tsOf(b.ts) - tsOf(a.ts));
      const dbKeys = new Set(dbPayments.map(mergeKey));
      const extraAudit = auditRows.filter((row: any) => !dbKeys.has(mergeKey(row))).length;
      setRows(merged.slice(0, limit));
      setTotal((res?.total ?? dbPayments.length) + extraAudit);
    } catch (e: any) {
      setError(e?.message || 'Payment history unavailable');
    } finally {
      setLoading(false);
    }
  }, [offset]);

  useEffect(() => { void load(); }, [load]);

  // Incremental refresh on live snapshot ticks; no page reload, no skeleton
  // replacement, and no extra requests while the tab is hidden.
  useEffect(() => {
    if (!seq || typeof document !== 'undefined' && document.hidden) return;
    void load(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [Math.floor(seq / 6)]);

  const page = Math.floor(offset / limit) + 1;
  const pages = Math.max(1, Math.ceil(total / limit));
  const configuredExplorerUrl = rows.find((r) => r.explorer_url)?.explorer_url || null;
  const explorerUrl = configuredExplorerUrl || defaultExplorerUrl;
  const txHref = (txid: string) => explorerUrl.includes('{txid}')
    ? explorerUrl.replace('{txid}', encodeURIComponent(txid))
    : `${explorerUrl.replace(/\/$/, '')}/tx/${encodeURIComponent(txid)}`;
  const nextPaymentAt = payoutState?.schedule?.next_payment_at || payoutState?.next_payment_at || null;
  const nextPaymentValue = nextPaymentAt ? fmtDate(Date.parse(nextPaymentAt))
    : payoutState?.schedule?.status === 'scheduled' ? 'scheduled' : 'Not Available';
  const feeTier = payoutState?.fee_tier || payoutState?.schedule?.fee_tier || null;
  const feeTierText = feeTier
    ? `${feeTier.confirmation_target} conf · ${fmtCoinAmount(feeTier.fee)} fee`
    : 'not_available';
  const payoutIntervalMs = payoutState?.schedule?.interval_ms || payoutState?.interval_ms || 600000;
  const payoutCycleText = payoutIntervalMs < 60000
    ? `${payoutIntervalMs / 1000} sec`
    : `${payoutIntervalMs / 60000} min`;

  return (
    <div className="space-y-6 md:space-y-8">
      <PageHeader
        eyebrow="PhantomX Mining Pool"
        title="Payment History"
        description="Pool payouts recorded by the backend after real PoI settlement. No balance or payment is fabricated when the payout engine has not recorded one. Transaction links open explorer.phantomx.biz.id, or the configured explorer when one is set."
        actions={
          <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto">
            <LiveStatusPill connection={connection} lastUpdate={lastUpdate} />
            <button onClick={() => void load()} className="px-btn-secondary"><RefreshCw size={16} /> Refresh</button>
          </div>
        }
      />

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><CreditCard size={18} className="text-px-primary" /> Payouts</CardTitle>
          <div className="text-xs text-px-muted">{fmtNum(total, 0)} recorded payments</div>
        </CardHeader>
        <CardContent className="space-y-4">
          <ErrorBanner message={error} />
          <div className="rounded-xl border border-px-line/70 bg-px-bg2/40 p-3 text-xs text-px-muted">
            Payout mode <span className="font-mono text-px-ink">{payoutState?.last_mode || 'not_available'}</span>
            {' · '}Last cycle <span className="font-mono text-px-ink">{payoutState?.last_run || 'not_available'}</span>
            {' · '}Recorded payments <span className="font-mono text-px-ink">{fmtNum(payoutState?.payments?.length || 0, 0)}</span>
            {' · '}Audit attempts <span className="font-mono text-px-ink">{fmtNum(payoutState?.last_results?.length || 0, 0)}</span>
            {' · '}Next payment <span className="font-mono text-px-ink">{nextPaymentValue}</span>
            {' · '}Cycle <span className="font-mono text-px-ink">{payoutCycleText} · sendmany</span>
            {' · '}Fee tier <span className="font-mono text-px-ink">{feeTierText}</span>
            <div className="mt-1">Reward maturity stays at 100 confirmations; the 2/4/6 target only selects the batch fee. Failed attempts are kept for audit with the real RPC reason, merged with their payment record, and have no on-chain transaction id; only sent rows link to a real transaction.</div>
          </div>
          <TableScroll label="Payment history">
            {loading ? <SkeletonRows /> : rows.length ? (
              <table className="px-table min-w-[760px]">
                <thead><tr><th>Time</th><th>Wallet</th><th>Amount</th><th>Status</th><th>Transaction</th></tr></thead>
                <tbody>
                  {rows.map((p: any, i: number) => (
                    <tr key={p.txid || i}>
                      <td className="text-xs text-px-muted">{fmtDate(p.ts || p.time)}</td>
                      <td className="font-mono text-xs">{p.address ? shorten(p.address, 12, 10) : 'not_available'}</td>
                      <td>{fmtCoinAmount(p.amount)}</td>
                      <td>
                        <StatusBadge status={p.status || 'unknown'} />
                        {p.error ? (
                          <div className="mt-1 max-w-[240px] truncate text-[11px] text-px-muted" title={String(p.error)}>
                            {String(p.error)}
                          </div>
                        ) : null}
                      </td>
                      <td className="font-mono text-xs">
                        {p.txid ? (
                          <a
                            className="px-link inline-flex min-h-[44px] items-center"
                            href={txHref(p.txid)}
                            target="_blank"
                            rel="noreferrer"
                            title={p.txid}
                          >
                            {shorten(p.txid, 12, 10)}
                          </a>
                        ) : (
                          <span title={String(p.status || '').toLowerCase() === 'failed'
                            ? `No on-chain transaction id: this payout attempt failed.${p.error ? ` ${p.error}` : ''}`
                            : 'No on-chain transaction id was recorded.'}>
                            not_available
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <div className="p-5"><EmptyState title="No payments recorded" description="Payouts appear here when the backend records a completed payment for this coin." icon={<CreditCard size={24} />} /></div>
            )}
          </TableScroll>
          <Pagination page={page} pages={pages} total={total} onPrev={() => setOffset(Math.max(0, offset - limit))} onNext={() => setOffset(offset + limit)} />
        </CardContent>
      </Card>
    </div>
  );
}
