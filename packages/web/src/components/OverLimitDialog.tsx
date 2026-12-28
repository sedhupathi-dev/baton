import type { OverLimit } from "@baton/shared";
import { Modal } from "./Modal.tsx";

/** Asks before opening a browser over the limit, with the machine's load right now. */
export function OverLimitDialog({
  profile,
  details,
  onOpenAnyway,
  onCancel,
  busy,
}: {
  profile: string;
  details: OverLimit;
  onOpenAnyway: () => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const m = details.machine;
  const memUsed = m ? Math.round(((m.memoryTotalMb - m.memoryAvailableMb) / m.memoryTotalMb) * 100) : null;
  return (
    <Modal title={`All ${details.max} browsers are in use`} onClose={onCancel}>
      <p className="muted" style={{ margin: 0 }}>
        {details.browsers.join(", ")} {details.browsers.length === 1 ? "is" : "are"} open. Opening {profile} makes it {details.open + 1} of{" "}
        {details.max}. Runs won't start until fewer than {details.max} are open.
      </p>
      {m ? (
        <div className="load">
          <div>
            <b>{m.cpuPercent}%</b>
            <span className="load-label">CPU now</span>
          </div>
          <div>
            <b>{memUsed}%</b>
            <span className="load-label">memory used · {(m.memoryAvailableMb / 1024).toFixed(1)} GB free</span>
          </div>
          <div>
            <b>{m.load1}</b>
            <span className="load-label">
              load, {m.cpus} threads · 15 min: {m.load15}
            </span>
          </div>
        </div>
      ) : (
        <p className="muted small">The machine's load can't be read here.</p>
      )}
      <div className="actions">
        <button type="button" className="btn" onClick={onCancel}>
          Wait
        </button>
        <button type="button" className="btn primary" onClick={onOpenAnyway} disabled={busy}>
          Open anyway
        </button>
      </div>
    </Modal>
  );
}
