import type { ReactNode } from "react";
import { ErrorBox } from "./ErrorBox.tsx";
import { Modal } from "./Modal.tsx";

/** Simple confirmation dialog for irreversible actions. */
export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel = "Cancel",
  danger = false,
  busy = false,
  error,
  onConfirm,
  onClose,
}: {
  title: string;
  message: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  error?: unknown;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Modal title={title} onClose={onClose}>
      <p className="modal-copy">{message}</p>
      <ErrorBox error={error} />
      <div className="actions">
        <button type="button" className="btn" disabled={busy} onClick={onClose}>
          {cancelLabel}
        </button>
        <button type="button" className={danger ? "btn danger-solid" : "btn primary"} disabled={busy} onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
