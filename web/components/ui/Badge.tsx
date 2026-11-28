import { cn } from '@/lib/utils';

type Variant = 'default' | 'success' | 'danger' | 'warning' | 'info' | 'primary';

const styles: Record<Variant, string> = {
  default: 'border-px-line bg-px-bg2/60 text-px-muted',
  success: 'border-px-success/25 bg-px-success/10 text-px-success',
  danger: 'border-px-danger/25 bg-px-danger/10 text-px-danger',
  warning: 'border-px-orange/25 bg-px-orange/10 text-px-orange',
  info: 'border-px-cyan/25 bg-px-cyan/10 text-px-cyan',
  primary: 'border-px-primary/25 bg-px-primary/10 text-px-primary',
};

export function Badge({
  children,
  variant = 'default',
  className,
}: {
  children: React.ReactNode;
  variant?: Variant;
  className?: string;
}) {
  return <span className={cn('px-badge', styles[variant], className)}>{children}</span>;
}

export function StatusBadge({ status }: { status?: string | null }) {
  const s = String(status || 'unknown').toLowerCase();
  if (['online', 'ok', 'active', 'enabled', 'confirmed', 'accepted', 'live', 'running', 'connected'].includes(s)) {
    return <Badge variant="success">{status}</Badge>;
  }
  if (['pending', 'stale', 'warning', 'connecting', 'degraded', 'orphaned', 'configured', 'submitted', 'found'].includes(s)) {
    return <Badge variant="warning">{status}</Badge>;
  }
  if (['offline', 'error', 'disabled', 'rejected', 'down', 'disconnected', 'bad', 'failed'].includes(s) || s.startsWith('rejected')) {
    return <Badge variant="danger">{status}</Badge>;
  }
  if (s === 'unknown' || s === 'n/a' || s === 'null') return <Badge variant="default">N/A</Badge>;
  return <Badge variant="info">{status}</Badge>;
}
