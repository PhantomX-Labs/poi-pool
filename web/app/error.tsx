'use client';

import { useEffect } from 'react';
import { TriangleAlert } from 'lucide-react';

export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    // Keep a lightweight console record for diagnostics without exposing
    // sensitive details in the UI.
    console.error('[mining-pool] page error', error);
  }, [error]);

  return (
    <div className="mx-auto max-w-xl rounded-2xl border border-px-danger/30 bg-px-danger/5 p-6 text-center">
      <TriangleAlert size={28} className="mx-auto mb-3 text-px-danger" />
      <h2 className="text-lg font-semibold text-px-ink">This page could not be loaded</h2>
      <p className="mt-2 text-sm text-px-muted">
        The backend may be temporarily unavailable. Your mining data is safe; try again in a moment.
      </p>
      <button className="px-btn-primary mt-5" onClick={reset}>Try again</button>
    </div>
  );
}
