import Link from 'next/link';
import { Compass } from 'lucide-react';

export default function NotFound() {
  return (
    <div className="mx-auto max-w-xl rounded-2xl border border-px-line bg-px-surface/70 p-8 text-center">
      <Compass size={28} className="mx-auto mb-3 text-px-primary" />
      <h2 className="text-lg font-semibold text-px-ink">Page not found</h2>
      <p className="mt-2 text-sm text-px-muted">The dashboard page you requested does not exist.</p>
      <Link href="/" className="px-btn-primary mt-5">Back to Overview</Link>
    </div>
  );
}
