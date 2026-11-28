'use client';

import type { ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Search, TriangleAlert } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { LiveConnection } from '@/lib/hooks';

/** Shared realtime connection indicator. Shows state + last updated time. */
export function LiveStatusPill({
  connection,
  lastUpdate,
  compact = false,
}: {
  connection: LiveConnection | 'live' | 'connecting' | 'polling' | undefined;
  lastUpdate?: number;
  compact?: boolean;
}) {
  const isLive = connection === 'live';
  const isConnecting = connection === 'connecting';
  const isReconnecting = connection === 'reconnecting';
  const isDegraded = connection === 'degraded' || connection === 'polling';
  const isOffline = connection === 'offline';
  const label = isLive ? 'CONNECTED'
    : isConnecting ? 'CONNECTING'
    : isReconnecting ? 'RECONNECTING'
    : isDegraded ? 'DEGRADED' : 'DISCONNECTED';
  const dot = isLive
    ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)] animate-pulse'
    : isReconnecting || isConnecting ? 'bg-amber-400 animate-pulse'
    : isOffline ? 'bg-px-danger' : 'bg-orange-400';
  const title = isLive ? 'Realtime stream connected'
    : isReconnecting ? 'Realtime stream reconnecting; REST fallback active'
    : isDegraded ? 'REST fallback active; realtime stream unavailable'
    : isOffline ? 'Realtime stream and REST fallback are unavailable'
    : 'Connecting to realtime stream';
  return (
    <span
      className={cn(
        'inline-flex min-h-[36px] items-center gap-1.5 rounded-xl border border-px-line bg-px-bg2/60 px-2.5 text-[11px] font-medium text-px-muted',
        compact ? 'py-1.5 sm:min-h-[36px] sm:py-2' : 'py-2'
      )}
      title={title}
    >
      <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', dot)} />
      <span className="whitespace-nowrap">
        {label}
        {lastUpdate ? ` · ${new Date(lastUpdate).toLocaleTimeString()}` : ''}
      </span>
    </span>
  );
}

export function ErrorBanner({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div role="alert" className="flex items-start gap-2 rounded-xl border border-px-danger/30 bg-px-danger/10 px-4 py-3 text-sm text-px-danger">
      <TriangleAlert size={16} className="mt-0.5 shrink-0" />
      <span>{message}</span>
    </div>
  );
}

export function Pagination({
  page,
  pages,
  total,
  onPrev,
  onNext,
}: {
  page: number;
  pages: number;
  total: number;
  onPrev: () => void;
  onNext: () => void;
}) {
  return (
    <div className="flex flex-col gap-3 text-sm sm:flex-row sm:items-center sm:justify-between">
      <div className="text-px-muted">
        Page {page} of {pages} · {total} results
      </div>
      <div className="flex items-center gap-2">
        <button className="px-btn-secondary min-h-[44px] !px-3" disabled={page <= 1} onClick={onPrev} aria-label="Previous page">
          <ChevronLeft size={16} /> Previous
        </button>
        <button className="px-btn-secondary min-h-[44px] !px-3" disabled={page >= pages} onClick={onNext} aria-label="Next page">
          Next <ChevronRight size={16} />
        </button>
      </div>
    </div>
  );
}

export function CoinSelect({
  coins,
  value,
  onChange,
  label = 'Coin',
}: {
  coins: any[];
  value: string;
  onChange: (symbol: string) => void;
  label?: string;
}) {
  return (
    <label className="block min-w-0">
      <span className="sr-only">{label}</span>
      <select
        className="px-select w-full min-w-0"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-label={label}
      >
        <option value="">All / Primary</option>
        {coins.map((c: any) => (
          <option key={c.symbol} value={c.symbol}>{c.name} ({c.symbol})</option>
        ))}
      </select>
    </label>
  );
}

export function SearchField({
  value,
  onChange,
  placeholder = 'Search...',
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  return (
    <label className="relative block min-w-0">
      <span className="sr-only">{placeholder}</span>
      <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-px-muted" />
      <input
        className="px-input min-h-[44px] pl-9"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
      />
    </label>
  );
}

/** Controlled horizontal table container with a mobile swipe affordance. */
export function TableScroll({ children, label = 'Scrollable data table' }: { children: ReactNode; label?: string }) {
  return (
    <div className="rounded-xl border border-px-line/70 bg-px-bg2/20">
      <div className="overflow-x-auto scrollbar-thin" tabIndex={0} role="region" aria-label={label}>
        {children}
      </div>
      <div className="border-t border-px-line/50 px-4 py-2 text-[11px] text-px-muted md:hidden">
        Swipe horizontally to see all columns →
      </div>
    </div>
  );
}

export function SkeletonRows({ rows = 5 }: { rows?: number }) {
  return (
    <div className="p-5 space-y-3" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => <div key={i} className="h-10 animate-pulse rounded bg-white/5" />)}
    </div>
  );
}
