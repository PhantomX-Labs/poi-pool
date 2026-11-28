import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { Card } from './Card';

export function StatCard({
  label,
  value,
  sub,
  icon,
  tone = 'default',
  className,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  icon?: ReactNode;
  tone?: 'default' | 'primary' | 'success' | 'danger' | 'warning' | 'purple';
  className?: string;
}) {
  const toneClass = {
    default: 'text-px-muted bg-px-bg2/60 border-px-line',
    primary: 'text-px-primary bg-px-primary/10 border-px-primary/20',
    success: 'text-px-success bg-px-success/10 border-px-success/20',
    danger: 'text-px-danger bg-px-danger/10 border-px-danger/20',
    warning: 'text-px-orange bg-px-orange/10 border-px-orange/20',
    purple: 'text-px-purple bg-px-purple/10 border-px-purple/20',
  }[tone];

  return (
    <Card className={cn('p-4 md:p-5', className)}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs font-medium uppercase tracking-wide text-px-muted">{label}</div>
          <div className="mt-2 font-display text-xl font-bold tracking-tight text-px-ink md:text-2xl break-words">
            {value}
          </div>
          {sub ? <div className="mt-1 text-xs text-px-muted">{sub}</div> : null}
        </div>
        {icon ? (
          <div
            className={cn(
              'flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border',
              toneClass
            )}
          >
            {icon}
          </div>
        ) : null}
      </div>
    </Card>
  );
}
