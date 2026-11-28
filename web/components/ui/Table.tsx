import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export function TableWrap({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('overflow-x-auto scrollbar-thin', className)}>{children}</div>;
}

export function Table({
  children,
  className,
  minWidth = '640px',
}: {
  children: ReactNode;
  className?: string;
  minWidth?: string;
}) {
  return (
    <table className={cn('px-table', className)} style={{ minWidth }}>
      {children}
    </table>
  );
}

export function EmptyState({
  title = 'No data available',
  description,
  icon,
  className,
}: {
  title?: string;
  description?: string;
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col items-center justify-center py-12 text-center', className)}>
      {icon ? <div className="mb-3 text-px-muted/60">{icon}</div> : null}
      <div className="font-medium text-px-ink/90">{title}</div>
      {description ? <div className="mt-1 max-w-md text-sm text-px-muted">{description}</div> : null}
    </div>
  );
}

export function LoadingRows({ rows = 5, cols = 5 }: { rows?: number; cols?: number }) {
  return (
    <>
      {Array.from({ length: rows }).map((_, i) => (
        <tr key={i}>
          {Array.from({ length: cols }).map((__, j) => (
            <td key={j} className="px-4 py-3">
              <div className="h-4 w-full max-w-[140px] animate-pulse rounded bg-white/10" />
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn('animate-pulse rounded-lg bg-white/10', className)} />;
}
