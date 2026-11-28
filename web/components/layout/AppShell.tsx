'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import {
  LayoutDashboard,
  Cpu,
  Boxes,
  CreditCard,
  BookOpen,
  Menu,
  X,
  ExternalLink,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { useLiveStatus } from '@/lib/hooks';

const navItems = [
  { href: '/', label: 'Overview', icon: LayoutDashboard },
  { href: '/workers', label: 'Workers', icon: Cpu },
  { href: '/blocks', label: 'Blocks', icon: Boxes },
  { href: '/payments', label: 'Payments', icon: CreditCard },
  { href: '/getting-started', label: 'Getting Started', icon: BookOpen },
];

function isActive(pathname: string, href: string) {
  if (href === '/') return pathname === '/';
  return pathname === href || pathname.startsWith(href + '/');
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [mobileOpen, setMobileOpen] = useState(false);
  // Shared tab-level stream: this does not create an extra connection because
  // useLiveStatus multiplexes all subscribers onto one EventSource.
  const {status, connection} = useLiveStatus(15000);

  useEffect(() => {
    setMobileOpen(false);
  }, [pathname]);

  // Lock page scroll and support Escape while the mobile drawer is open.
  useEffect(() => {
    if (!mobileOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileOpen(false);
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [mobileOpen]);

  const activeLabel = useMemo(() => {
    const item = navItems.find((n) => isActive(pathname, n.href));
    return item?.label || 'Mining Pool';
  }, [pathname]);

  const networkLabel = connection === 'live' ? 'CONNECTED'
    : connection === 'reconnecting' ? 'RECONNECTING'
    : connection === 'degraded' ? 'DEGRADED'
    : connection === 'offline' ? 'DISCONNECTED' : 'CONNECTING';

  return (
    <div className="min-h-screen bg-px-bg text-px-ink">
      {/* Top Navbar */}
      <header className="sticky top-0 z-40 border-b border-px-line bg-px-bg/80 backdrop-blur-xl">
        <div className="mx-auto flex h-16 max-w-[1600px] items-center justify-between px-4 lg:px-6">
          <div className="flex items-center gap-3">
            <Link href="/" className="flex min-h-[44px] items-center gap-3 group">
              <div className="relative flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-px-primary to-px-violet shadow-glow">
                <span className="font-display text-sm font-bold text-white">PX</span>
                <span className="absolute inset-0 rounded-xl ring-1 ring-inset ring-white/20" />
              </div>
              <div className="leading-tight">
                <div className="font-display text-sm font-bold tracking-tight text-px-ink group-hover:text-white transition-colors">
                  PhantomX <span className="text-px-primary">Mining Pool</span>
                </div>
                <div className="text-[11px] text-px-muted">PhantomX Ecosystem</div>
              </div>
            </Link>
          </div>

          <nav className="hidden min-w-0 items-center gap-0.5 lg:flex xl:gap-1">
            {navItems.map((item) => {
              const active = isActive(pathname, item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={cn(
                    'relative inline-flex min-h-[44px] items-center whitespace-nowrap rounded-xl px-2.5 py-2 text-sm font-medium transition-colors xl:px-3',
                    active
                      ? 'text-px-ink bg-white/5'
                      : 'text-px-muted hover:text-px-ink hover:bg-white/5'
                  )}
                >
                  {item.label}
                  {active && (
                    <span className="absolute inset-x-2.5 -bottom-[13px] h-[2px] rounded-full bg-gradient-to-r from-px-primary to-px-cyan xl:inset-x-3" />
                  )}
                </Link>
              );
            })}
          </nav>

          <div className="flex items-center gap-2">
            <span className="hidden items-center gap-1.5 rounded-xl border border-px-line bg-px-bg2/60 px-2.5 py-2 text-[11px] text-px-muted xl:inline-flex" title="Node/network status">
              <span className={cn(
                'h-1.5 w-1.5 rounded-full',
                connection === 'live' ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)] animate-pulse'
                  : connection === 'reconnecting' || connection === 'connecting' ? 'bg-amber-400 animate-pulse'
                  : connection === 'offline' ? 'bg-px-danger' : 'bg-orange-400'
              )} />
              {networkLabel}
              {status?.network?.height != null ? ` · #${status.network.height}` : ''}
            </span>
            {/* Admin Panel entry is intentionally hidden from the UI.
                The /admin route and its backend logic remain fully functional
                and can be opened directly by URL. */}
            <a
              href="https://exchange.phantomx.biz.id/"
              target="_blank"
              rel="noopener noreferrer"
              className="hidden min-h-[44px] items-center gap-1.5 rounded-xl border border-px-line bg-px-bg2/60 px-3 py-1.5 text-xs font-medium text-px-muted hover:text-px-ink hover:border-white/10 hover:bg-px-elevated transition-colors xl:inline-flex"
            >
              PhantomX Exchange <ExternalLink size={13} />
            </a>
            <button
              type="button"
              className="inline-flex h-11 w-11 items-center justify-center rounded-xl border border-px-line bg-px-bg2/60 text-px-muted hover:text-px-ink hover:bg-px-elevated lg:hidden"
              onClick={() => setMobileOpen((v) => !v)}
              aria-label="Toggle menu"
              aria-expanded={mobileOpen}
              aria-controls="mobile-navigation"
            >
              {mobileOpen ? <X size={18} /> : <Menu size={18} />}
            </button>
          </div>
        </div>
      </header>

      <div className="mx-auto w-full max-w-[1600px]">
        {/* Mobile navigation drawer (phones only) */}
        {mobileOpen && (
          <div
            id="mobile-navigation"
            className="fixed inset-0 z-50 lg:hidden"
            role="dialog"
            aria-modal="true"
            aria-label="Navigation"
          >
            <div
              className="absolute inset-0 bg-black/60 backdrop-blur-sm"
              onClick={() => setMobileOpen(false)}
            />
            <aside className="absolute right-0 top-0 flex h-full w-[min(20rem,85vw)] flex-col border-l border-px-line bg-px-bg shadow-premium">
              <div className="flex items-center justify-between border-b border-px-line px-4 py-3.5">
                <button
                  type="button"
                  className="inline-flex h-11 w-11 items-center justify-center rounded-lg border border-px-line text-px-muted hover:text-px-ink"
                  onClick={() => setMobileOpen(false)}
                  aria-label="Close menu"
                >
                  <X size={16} />
                </button>
                <div className="flex items-center gap-2">
                  <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-px-primary to-px-violet">
                    <span className="font-display text-xs font-bold text-white">PX</span>
                  </div>
                  <div className="leading-tight text-right">
                    <div className="font-display text-sm font-semibold text-px-ink">
                      PhantomX <span className="text-px-primary">Mining Pool</span>
                    </div>
                    <div className="text-[11px] text-px-muted">PhantomX Ecosystem</div>
                  </div>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto overscroll-contain p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
                <div className="mb-2 px-1 text-[11px] font-semibold uppercase tracking-wider text-px-muted/80">
                  Navigation
                </div>
                <nav className="space-y-1">
                  {navItems.map((item) => {
                    const Icon = item.icon;
                    const active = isActive(pathname, item.href);
                    return (
                      <Link
                        key={item.href}
                        href={item.href}
                        onClick={() => setMobileOpen(false)}
                        className={cn(
                          'flex items-center gap-3 rounded-xl border px-3 py-2.5 text-sm font-medium transition-colors',
                          active
                            ? 'border-px-primary/20 bg-px-primary/10 text-px-ink'
                            : 'border-transparent text-px-muted hover:bg-white/5 hover:text-px-ink'
                        )}
                      >
                        <span
                          className={cn(
                            'flex h-8 w-8 items-center justify-center rounded-lg border',
                            active
                              ? 'border-px-primary/30 bg-px-primary/15 text-px-primary'
                              : 'border-px-line bg-px-bg2/60 text-px-muted'
                          )}
                        >
                          <Icon size={16} />
                        </span>
                        <span className="flex-1">{item.label}</span>
                        {active && <span className="h-1.5 w-1.5 rounded-full bg-px-primary" />}
                      </Link>
                    );
                  })}
                </nav>

                <div className="mt-4 space-y-2">
                  {/* Hidden from navigation; open /admin directly by URL. */}
                  <a
                    href="https://exchange.phantomx.biz.id/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center justify-between rounded-xl border border-px-line bg-px-bg2/50 px-3 py-2.5 text-sm text-px-muted hover:text-px-ink"
                  >
                    PhantomX Exchange <ExternalLink size={14} />
                  </a>
                </div>
              </div>
            </aside>
          </div>
        )}

        {/* Main content */}
        <main className="min-w-0">
          <div className="border-b border-px-line/60 bg-px-bg/20 lg:hidden">
            <div className="px-4 py-3 text-xs text-px-muted">
              PhantomX Mining Pool <span className="mx-1 text-px-line">/</span>{' '}
              <span className="text-px-ink">{activeLabel}</span>
            </div>
          </div>
          <div className="px-4 py-6 md:px-6 md:py-8 lg:px-8">{children}</div>
          <footer className="border-t border-px-line px-4 py-6 text-xs text-px-muted md:px-6 lg:px-8">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                © {new Date().getFullYear()} <span className="text-px-ink">PhantomX Mining Pool</span>.
                Part of the PhantomX Ecosystem.
              </div>
              <div className="flex items-center gap-4">
                <a
                  href="https://exchange.phantomx.biz.id/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-h-[44px] items-center px-1 transition-colors hover:text-px-ink"
                >
                  PhantomX Exchange
                </a>
                <Link href="/getting-started" className="inline-flex min-h-[44px] items-center px-1 transition-colors hover:text-px-ink">
                  Getting Started
                </Link>
              </div>
            </div>
          </footer>
        </main>
      </div>
    </div>
  );
}
