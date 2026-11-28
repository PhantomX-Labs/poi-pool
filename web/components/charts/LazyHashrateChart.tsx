'use client';

import dynamic from 'next/dynamic';

// Recharts is heavy and only needed below the fold on overview/coin pages
// pages. Loading it in a separate chunk keeps the initial dashboard light.
export const HashrateChart = dynamic(
  () => import('./HashrateChart').then((m) => m.HashrateChart),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-[280px] items-center justify-center rounded-xl border border-px-line/60 bg-px-bg2/30 text-xs text-px-muted">
        Loading chart...
      </div>
    ),
  }
);
