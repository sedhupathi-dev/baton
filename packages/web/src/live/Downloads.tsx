import { formatBytes, type LiveDownload } from "@baton/shared";
import { useContext, useEffect, useRef } from "react";
import { Icon } from "../components/Icon.tsx";
import { LiveAccessContext, linkQuery } from "./access.ts";

export type DownloadToast = { item: LiveDownload; kind: "started" | "completed" | "failed" };

export function DownloadsPanel({
  open,
  items,
  watching,
  profile,
  onClose,
}: {
  open: boolean;
  items: LiveDownload[];
  watching: boolean;
  profile: string;
  onClose: () => void;
}) {
  const { linked } = useContext(LiveAccessContext);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [open, onClose]);
  if (!open) return null;
  const active = items.filter((x) => x.state === "in_progress").length;
  const ordered = [...items].sort((a, b) => {
    const rank = (s: LiveDownload["state"]) => (s === "in_progress" ? 0 : s === "completed" ? 1 : s === "failed" ? 2 : 3);
    return rank(a.state) - rank(b.state) || b.startedAt.localeCompare(a.startedAt);
  });
  return (
    <div className="downloads-popover" id="live-downloads-panel" role="dialog" aria-label="Session downloads" ref={panel}>
      <div className="downloads-header">
        <div>
          <div className="downloads-title">
            Downloads <span className="count-pill num">{items.length}</span>
          </div>
          {active > 0 && <div className="small muted">{active} downloading</div>}
        </div>
        <button type="button" className="icon-btn" aria-label="Close downloads" onClick={onClose}>
          <Icon name="cross" size={15} />
        </button>
      </div>
      <div className="downloads-list">
        {ordered.map((item) => {
          const pct =
            item.totalBytes && item.totalBytes > 0 ? Math.min(100, Math.round((item.receivedBytes / item.totalBytes) * 100)) : null;
          return (
            <div className="download-row" key={item.id}>
              <div className="download-main">
                <div className="download-name" title={item.filename}>
                  {item.filename}
                </div>
                <div className="download-sub small muted num">
                  {item.state === "in_progress" &&
                    item.totalBytes !== null &&
                    `${formatBytes(item.receivedBytes)} of ${formatBytes(item.totalBytes)} · ${pct}%`}
                  {item.state === "in_progress" && item.totalBytes === null && `${formatBytes(item.receivedBytes)} · Downloading…`}
                  {item.state === "completed" && `${formatBytes(item.totalBytes ?? item.receivedBytes)} · Ready`}
                  {item.state === "failed" && (
                    <>
                      <span className="bad">Failed</span>
                      {item.error ? ` · ${item.error}` : ""}
                    </>
                  )}
                  {item.state === "cancelled" && "Cancelled"}
                </div>
                {item.state === "in_progress" && (
                  <div className={item.totalBytes === null ? "mini-bar indeterminate" : "mini-bar"}>
                    {item.totalBytes !== null && <span style={{ width: `${pct ?? 0}%` }} />}
                  </div>
                )}
              </div>
              <div className="download-action">
                {item.state === "completed" && !watching && (
                  <a
                    className="btn small"
                    href={`/api/live/${encodeURIComponent(profile)}/downloads/${encodeURIComponent(item.id)}${linkQuery(linked)}`}
                    download={item.filename}
                    aria-label={`Save ${item.filename} to this device`}
                  >
                    <Icon name="download" size={13} /> Save
                  </a>
                )}
                {item.state === "in_progress" && <span className="small muted">Downloading…</span>}
              </div>
            </div>
          );
        })}
      </div>
      <div className="downloads-footer small muted">
        {watching
          ? "Files are cleared the next time this profile's browser opens. Take control to save them to your device."
          : "Files are cleared the next time this profile's browser opens. Save what you need to your device."}
      </div>
    </div>
  );
}

export function DownloadToastView({
  toast,
  watching,
  profile,
  onShow,
  onDismiss,
}: {
  toast: DownloadToast | null;
  watching: boolean;
  profile: string;
  onShow: () => void;
  onDismiss: () => void;
}) {
  const { linked } = useContext(LiveAccessContext);
  if (!toast) return null;
  const item = toast.item;
  return (
    <div className={`download-toast ${toast.kind === "failed" ? "failed" : ""}`} role="status" aria-live="polite">
      <div className="download-toast-text">
        {toast.kind === "started" && `Downloading ${item.filename}…`}
        {toast.kind === "completed" && `${item.filename}${watching ? " downloaded" : ""}`}
        {toast.kind === "failed" && `Couldn't download ${item.filename}`}
        {toast.kind === "completed" && !watching && (
          <span className="muted small"> · {formatBytes(item.totalBytes ?? item.receivedBytes)}</span>
        )}
      </div>
      {toast.kind === "completed" && !watching ? (
        <>
          <a
            className="btn small"
            href={`/api/live/${encodeURIComponent(profile)}/downloads/${encodeURIComponent(item.id)}${linkQuery(linked)}`}
            download={item.filename}
          >
            Save
          </a>
          <button type="button" className="icon-btn" aria-label="Dismiss" onClick={onDismiss}>
            <Icon name="cross" size={13} />
          </button>
        </>
      ) : (
        <>
          <button type="button" className="btn small ghost" onClick={onShow}>
            Show
          </button>
          <button type="button" className="icon-btn" aria-label="Dismiss" onClick={onDismiss}>
            <Icon name="cross" size={13} />
          </button>
        </>
      )}
    </div>
  );
}
