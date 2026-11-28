'use client';

import { useId, useMemo } from 'react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { fmtHashrate } from '@/lib/format';
import { EmptyState } from '@/components/ui';

type Point = { ts: number; hashrate: number; shares?: number };

function formatTick(ts: number, rangeHint?: string) {
  const d = new Date(ts);
  if (rangeHint === '7d' || rangeHint === '30d') {
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function HashrateChart({
  data,
  height = 280,
  rangeHint,
  color = '#3678FF',
  valueLabel = 'Hashrate',
  formatValue,
  emptyTitle = 'No hashrate history yet',
  emptyDescription = 'Recorded valid share work will appear here as soon as miners submit shares.',
}: {
  data: Point[];
  height?: number;
  rangeHint?: string;
  color?: string;
  valueLabel?: string;
  formatValue?: (v: number) => string;
  emptyTitle?: string;
  emptyDescription?: string;
}) {
  // Unique ids avoid SVG gradient collisions when charts share a page.
  const gradientId = useId().replace(/:/g, '');
  const chartData = useMemo(
    () => (data || []).map((p) => ({ ts: Number(p.ts), hashrate: Number(p.hashrate) || 0 })),
    [data]
  );

  if (!chartData.length) {
    return (
      <div style={{ minHeight: Math.min(height, 200) }}>
        <EmptyState
          title={emptyTitle}
          description={emptyDescription}
          icon={<span className="text-2xl">📈</span>}
        />
      </div>
    );
  }

  return (
    <div style={{ width: '100%', height }} className="min-w-0">
      <ResponsiveContainer>
        <AreaChart data={chartData} margin={{ top: 10, right: 8, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.35} />
              <stop offset="100%" stopColor={color} stopOpacity={0.02} />
            </linearGradient>
          </defs>
          <CartesianGrid stroke="rgba(255,255,255,0.06)" strokeDasharray="3 4" vertical={false} />
          <XAxis
            dataKey="ts"
            tickFormatter={(v) => formatTick(Number(v), rangeHint)}
            tick={{ fill: '#8C9AB3', fontSize: 10 }}
            axisLine={{ stroke: 'rgba(255,255,255,0.08)' }}
            tickLine={false}
            minTickGap={16}
          />
          <YAxis
            tickFormatter={(v) => (formatValue ? formatValue(Number(v)) : fmtHashrate(v))}
            tick={{ fill: '#8C9AB3', fontSize: 10 }}
            axisLine={false}
            tickLine={false}
            width={56}
          />
          <Tooltip
            cursor={{ stroke: 'rgba(255,255,255,0.12)', strokeWidth: 1 }}
            contentStyle={{
              background: '#111B2D',
              border: '1px solid rgba(255,255,255,0.08)',
              borderRadius: 12,
              boxShadow: '0 18px 40px -24px rgba(2,6,23,0.9)',
              color: '#F4F7FF',
              fontSize: 12,
            }}
            labelStyle={{ color: '#8C9AB3', fontSize: 12, marginBottom: 4 }}
            formatter={(value: any) => [
              formatValue ? formatValue(Number(value)) : fmtHashrate(value),
              valueLabel,
            ]}
            labelFormatter={(label) => new Date(Number(label)).toLocaleString()}
          />
          <Area
            type="monotone"
            dataKey="hashrate"
            stroke={color}
            strokeWidth={2.5}
            fill={`url(#${gradientId})`}
            dot={false}
            activeDot={{ r: 4, fill: color, stroke: '#070B14', strokeWidth: 2 }}
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}
