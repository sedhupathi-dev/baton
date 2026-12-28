import { useQuery } from "@tanstack/react-query";
import { api, keys } from "../api.ts";

/** Browsers in use against the limit, one cell each; cells over the limit are marked. */
export function BrowserMeter() {
  const status = useQuery({ queryKey: keys.status, queryFn: () => api.call("status"), refetchInterval: 10_000 });
  if (!status.data) return null;
  const { open, max } = status.data.browsers;
  const cells = Math.max(open, max);
  return (
    <span className="meter">
      Browsers
      <span className="cells" aria-hidden="true">
        {Array.from({ length: cells }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: cells are positions, not items
          <span key={i} className={`meter-cell ${i < open ? (i >= max ? "over" : "on") : ""}`} />
        ))}
      </span>
      {open} of {max}
    </span>
  );
}
