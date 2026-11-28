'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * Renders a numeric value and briefly flashes green/red when it changes so
 * incoming live updates are visible without reloading the page.
 */
export function LiveValue({value, className = '', children}: {
  value: string | number | null | undefined;
  className?: string;
  children?: React.ReactNode;
}) {
  const prev = useRef<string | number | null | undefined>(value);
  const [dir, setDir] = useState<'up' | 'down' | ''>('');

  useEffect(() => {
    const before = prev.current;
    prev.current = value;
    if (before == null || value == null || before === value) return;
    const a = Number(before), b = Number(value);
    setDir(Number.isFinite(a) && Number.isFinite(b) && b < a ? 'down' : 'up');
    const id = setTimeout(() => setDir(''), 900);
    return () => clearTimeout(id);
  }, [value]);

  return (
    <span className={`px-live ${dir === 'up' ? 'px-live-up' : dir === 'down' ? 'px-live-down' : ''} ${className}`}>
      {children ?? value}
    </span>
  );
}
