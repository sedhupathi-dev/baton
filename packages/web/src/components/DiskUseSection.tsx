import { type DiskUse, formatBytes } from "@baton/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api, keys } from "../api.ts";
import { ago, exactTimeWithZone } from "../format.ts";
import { useCan } from "../roles.ts";
import { ErrorBox } from "./ErrorBox.tsx";
import { Icon } from "./Icon.tsx";
import { TableSkeleton } from "./Skeleton.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { useNow } from "./When.tsx";

type DiskPartKey = keyof DiskUse["parts"];

type PartMeta = {
  key: DiskPartKey;
  label: string;
  autoCleaned: boolean;
  describe: (retentionDays?: number) => string;
  linkToTrash?: boolean;
};

const LOW_FREE_BYTES = 1024 ** 3; // 1 GB

const days = (n: number) => (n === 1 ? "1 day" : `${n} days`);

const PARTS: readonly PartMeta[] = [
  {
    key: "profiles",
    label: "Browser profiles",
    autoCleaned: false,
    describe: () => "Saved logins, cookies and browser cache. Kept until you delete a profile.",
  },
  {
    key: "runs",
    label: "Runs",
    autoCleaned: true,
    describe: (n) =>
      n === undefined
        ? "Screenshots, logs and saved files from past runs. Removed automatically after the retention period."
        : `Screenshots, logs and saved files from past runs. Removed after ${days(n)} (${days(n * 2)} for failed runs).`,
  },
  {
    key: "uploads",
    label: "Uploads",
    autoCleaned: true,
    describe: (n) =>
      n === undefined
        ? "Files sent through the live view's file picker. Removed automatically after the retention period. While a run of that profile hasn't ended, its files stay."
        : `Files sent through the live view's file picker. Removed after ${days(n)}. While a run of that profile hasn't ended, its files stay.`,
  },
  {
    key: "downloads",
    label: "Downloads",
    autoCleaned: true,
    describe: (n) =>
      n === undefined
        ? "Files saved by browsers during runs or manual browsing. Cleared each time that profile's browser opens again, or removed automatically after the retention period. While a run of that profile hasn't ended, its files stay."
        : `Files saved by browsers during runs or manual browsing. Cleared each time that profile's browser opens again, or removed after ${days(n)}. While a run of that profile hasn't ended, its files stay.`,
  },
  {
    key: "trash",
    label: "Trash",
    autoCleaned: true,
    describe: (n) =>
      n === undefined
        ? "Deleted profiles kept temporarily so they can be restored. Purged automatically after the retention period."
        : `Deleted profiles kept temporarily so they can be restored. Purged after ${days(n)}.`,
    linkToTrash: true,
  },
  {
    key: "database",
    label: "Database",
    autoCleaned: false,
    describe: (n) =>
      n === undefined
        ? "Settings, profiles, run history and recent events. Old events are pruned automatically; the database itself stays."
        : `Settings, profiles, run history and recent events. Events older than ${days(n)} are pruned; the database itself stays.`,
  },
  {
    key: "backups",
    label: "Database backups",
    autoCleaned: true,
    describe: () => "Safety copies made before database upgrades. The 3 newest are kept.",
  },
  {
    key: "other",
    label: "Other",
    autoCleaned: false,
    describe: () => "Other files in Baton's data folder, such as config and lock files. Not cleaned up automatically.",
  },
];

function shareOf(part: number, total: number): string | null {
  if (part <= 0 || total <= 0) return null;
  const pct = (part / total) * 100;
  return pct < 1 ? "<1%" : `${Math.round(pct)}%`;
}

function diskShare(used: number, free: number): string {
  if (used <= 0) return "No space used yet";
  const volume = used + free;
  if (volume <= 0) return "Baton data folder";
  const pct = (used / volume) * 100;
  if (pct < 1) return "Less than 1% of disk";
  return `${pct < 10 ? pct.toFixed(1) : Math.round(pct)}% of disk`;
}

/** Shows how much disk space Baton uses, part by part, along with what gets cleaned up automatically. */
export function DiskUseSection({
  retentionDays,
  onEditRetention,
}: {
  retentionDays?: number | undefined;
  onEditRetention?: (() => void) | undefined;
}) {
  const now = useNow(30_000);
  const can = useCan();
  // Measured on demand (large profile folders can take a moment): no polling, no refetch on window focus.
  const disk = useQuery({
    queryKey: keys.disk,
    queryFn: () => api.call("disk"),
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  });

  const data = disk.data;
  const sortedParts = data
    ? [...PARTS].sort((a, b) => data.parts[b.key] - data.parts[a.key] || PARTS.indexOf(a) - PARTS.indexOf(b))
    : PARTS;
  const lowSpace = data !== undefined && data.free < LOW_FREE_BYTES;

  return (
    <section className="section" aria-label="Disk use">
      <div className="card disk-summary">
        <div className="disk-head">
          <div className="disk-head-copy">
            <h2>Disk use</h2>
            <p className="muted small disk-measured">
              {disk.isPending && !data ? (
                "Measuring Baton's data folder…"
              ) : data ? (
                <>
                  Measured <Tooltip label={ago(data.at, now)}>{exactTimeWithZone(data.at)}</Tooltip>
                </>
              ) : (
                "Could not measure disk space."
              )}
            </p>
          </div>
          <button
            type="button"
            className="btn small"
            disabled={disk.isFetching}
            onClick={() => {
              void disk.refetch();
            }}
          >
            <Icon name="reload" size={13} />
            {disk.isFetching ? "Measuring…" : "Refresh"}
          </button>
        </div>

        {disk.error && (
          <div className="disk-error">
            <ErrorBox error={disk.error} />
            {!data && (
              <div>
                <button
                  type="button"
                  className="btn small"
                  disabled={disk.isFetching}
                  onClick={() => {
                    void disk.refetch();
                  }}
                >
                  Try again
                </button>
              </div>
            )}
          </div>
        )}

        {disk.isPending && !data && <TableSkeleton rows={4} label="Measuring disk use" />}

        {data && (
          <>
            <div className="disk-metrics">
              <div className="disk-metric">
                <span className="disk-metric-label">Used by Baton</span>
                <b className="disk-metric-val num">{formatBytes(data.total)}</b>
                <span className="muted small">{diskShare(data.total, data.free)}</span>
              </div>
              <div className="disk-metric">
                <span className="disk-metric-label">
                  <span>Free on disk</span>
                  {lowSpace && <span className="pill warn">Low space</span>}
                </span>
                <b className="disk-metric-val num">{formatBytes(data.free)}</b>
                <span className="muted small">Available on this volume</span>
              </div>
            </div>

            <div className="disk-bar" aria-hidden="true">
              {data.total > 0 &&
                sortedParts
                  .filter((p) => data.parts[p.key] > 0)
                  .map((p) => (
                    <span
                      key={p.key}
                      className={`disk-bar-seg disk-tone-${p.key}`}
                      style={{ flexGrow: data.parts[p.key] }}
                      title={`${p.label}: ${formatBytes(data.parts[p.key])}`}
                    />
                  ))}
            </div>
          </>
        )}
      </div>

      {data && (
        <section className="settings-group" aria-label="Disk use breakdown">
          <div className="settings-group-head">
            <h3 className="settings-group-title">Breakdown</h3>
            <span className="muted small">Largest first</span>
          </div>
          {sortedParts.map((part) => {
            const bytes = data.parts[part.key];
            const pct = shareOf(bytes, data.total);
            return (
              <div key={part.key} className="disk-row" data-disk-part={part.key}>
                <div className="disk-part-info">
                  <div className="disk-part-head">
                    <span className={`disk-swatch disk-tone-${part.key}${bytes === 0 ? " empty" : ""}`} aria-hidden="true" />
                    <span className="disk-part-name">{part.label}</span>
                    <span className={`pill${part.autoCleaned ? " ok" : ""}`}>{part.autoCleaned ? "Auto-cleaned" : "Kept"}</span>
                  </div>
                  <p className="muted small disk-part-desc">
                    {part.describe(retentionDays)}
                    {part.linkToTrash && can("trash.list") && (
                      <>
                        {" "}
                        <Link to="/trash">Open Trash</Link>
                      </>
                    )}
                  </p>
                </div>
                <div className="disk-part-size">
                  <b className={`num${bytes === 0 ? " muted light" : ""}`}>{formatBytes(bytes)}</b>
                  {pct && <span className="muted small num">{pct}</span>}
                </div>
              </div>
            );
          })}
        </section>
      )}

      <div className="card disk-note">
        <p className="muted small">
          {retentionDays === undefined
            ? "Automatic cleanup runs daily using your data retention setting. Runs, uploads, downloads, trashed profiles and old events are removed on their own; browser profiles and the database stay until you remove them."
            : `Automatic cleanup runs daily using your data retention setting (${days(retentionDays)}). Runs, uploads, downloads, trashed profiles and old events are removed on their own; browser profiles and the database stay until you remove them.`}
        </p>
        {onEditRetention && (
          <button type="button" className="btn small ghost" onClick={onEditRetention}>
            Change retention
          </button>
        )}
      </div>
    </section>
  );
}
