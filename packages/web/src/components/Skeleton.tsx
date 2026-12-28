/** Quiet loading placeholders that preserve page structure while data arrives. */
export function TableSkeleton({ rows = 4, label = "Loading" }: { rows?: number; label?: string }) {
  return (
    <div className="card skeleton-card" role="status" aria-busy="true" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder rows
        <div key={i} className="skeleton-row" />
      ))}
    </div>
  );
}

export function CardsSkeleton({ count = 2, label = "Loading" }: { count?: number; label?: string }) {
  return (
    <div className="grid2" role="status" aria-busy="true" aria-label={label}>
      {Array.from({ length: count }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder cards
        <div key={i} className="card skeleton-card">
          <div className="skeleton-row short" />
          <div className="skeleton-row" />
          <div className="skeleton-row" />
        </div>
      ))}
    </div>
  );
}
