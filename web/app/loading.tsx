export default function Loading() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Loading page">
      <div className="space-y-3">
        <div className="h-3 w-32 animate-pulse rounded bg-white/10" />
        <div className="h-8 w-2/3 max-w-md animate-pulse rounded bg-white/10" />
        <div className="h-4 w-full max-w-xl animate-pulse rounded bg-white/5" />
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {[1, 2, 3, 4].map((i) => (
          <div key={i} className="h-28 animate-pulse rounded-2xl border border-px-line bg-px-bg2/40" />
        ))}
      </div>
      <div className="h-64 animate-pulse rounded-2xl border border-px-line bg-px-bg2/40" />
    </div>
  );
}
