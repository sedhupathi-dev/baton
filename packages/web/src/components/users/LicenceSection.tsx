import type { LicenceStatus } from "@baton/shared";
import { useState } from "react";
import { api } from "../../api.ts";
import { day } from "../../format.ts";
import { ConfirmDialog } from "../ConfirmDialog.tsx";
import { ErrorBox } from "../ErrorBox.tsx";
import { Modal } from "../Modal.tsx";
import { useAction } from "../useAction.ts";

/** The licence's state, in words. */
export function licenceWords({ state, reason, licence }: LicenceStatus): string {
  if (state === "valid") return "Active";
  if (state === "grace" && licence) return `Ended on ${day(licence.expiresAt)}; keeps working until ${day(licence.graceEndsAt)}`;
  if (state === "expired") return "Ended";
  return `Not valid${reason ? `: ${reason}` : ""}`;
}

/** The key is as good as the licence: held only in this dialog, sent with `useAction`. */
function KeyDialog({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const [key, setKey] = useState("");
  const { busy, error, setError, run } = useAction();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!(await run(() => api.call("licence.set", { body: { key: key.trim() } })))) return;
    onChanged();
    onClose();
  };
  return (
    <Modal title="Enter a licence key" onClose={onClose}>
      <form className="stack" method="post" onSubmit={(e) => void submit(e)}>
        <label className="field">
          Licence key
          <textarea
            className="code"
            rows={5}
            required
            autoComplete="off"
            spellCheck={false}
            value={key}
            onChange={(e) => {
              setKey(e.target.value);
              setError(null);
            }}
          />
        </label>
        <ErrorBox error={error} />
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy || !key.trim()}>
            {busy ? "Saving…" : "Save key"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function RemoveDialog({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const { busy, error, run } = useAction();
  const remove = async () => {
    if (!(await run(() => api.call("licence.delete")))) return;
    onChanged();
    onClose();
  };
  return (
    <ConfirmDialog
      title="Remove the licence?"
      message="Only admins can sign in without a licence. Nobody is deleted."
      confirmLabel="Remove"
      danger
      busy={busy}
      error={error}
      onConfirm={() => void remove()}
      onClose={onClose}
    />
  );
}

/** The team licence: who holds it, how many seats are taken, when it ends, and entering or removing a key. */
export function LicenceSection({ status, seatsUsed, onChanged }: { status: LicenceStatus; seatsUsed: number; onChanged: () => void }) {
  const [dialog, setDialog] = useState<"key" | "remove" | null>(null);
  const close = () => setDialog(null);
  const { licence, state } = status;
  return (
    <section className="section" aria-labelledby="licence-heading">
      <h2 id="licence-heading">Licence</h2>
      <div className="card">
        {state === "none" ? (
          <p className="muted small">No licence: this server has one user. A team licence allows more.</p>
        ) : (
          <dl className="licence-facts">
            {licence && (
              <>
                <dt>Holder</dt>
                <dd>{licence.holder}</dd>
                <dt>Seats</dt>
                <dd>
                  {seatsUsed} of {licence.seats} used
                </dd>
                <dt>Ends on</dt>
                <dd>{day(licence.expiresAt)}</dd>
              </>
            )}
            <dt>State</dt>
            <dd>{licenceWords(status)}</dd>
          </dl>
        )}
        <div className="row">
          <button type="button" className="btn small" onClick={() => setDialog("key")}>
            Enter a key
          </button>
          {state !== "none" && (
            <button type="button" className="btn small ghost danger" onClick={() => setDialog("remove")}>
              Remove
            </button>
          )}
        </div>
      </div>
      {dialog === "key" && <KeyDialog onClose={close} onChanged={onChanged} />}
      {dialog === "remove" && <RemoveDialog onClose={close} onChanged={onChanged} />}
    </section>
  );
}
