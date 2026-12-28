import { useState } from "react";
import { copyText } from "../Copy.tsx";
import { Modal } from "../Modal.tsx";
import { makePassword } from "./password.ts";

/** A new password for someone: typed, or made here. `made` says it has to be shown once, since nobody has seen it. */
export type NewPassword = { value: string; made: boolean };

export function PasswordField({
  label,
  password,
  onChange,
}: {
  label: string;
  password: NewPassword;
  onChange: (next: NewPassword) => void;
}) {
  const [shown, setShown] = useState(false);
  return (
    <span className="row secret-value-row">
      <label className="field">
        {label}
        <input
          type={shown ? "text" : "password"}
          required
          autoComplete="new-password"
          spellCheck={false}
          value={password.value}
          onChange={(e) => onChange({ value: e.target.value, made: false })}
        />
      </label>
      <button type="button" className="btn small ghost" aria-pressed={shown} onClick={() => setShown(!shown)}>
        {shown ? "Hide" : "Show"}
      </button>
      <button type="button" className="btn small" onClick={() => onChange({ value: makePassword(), made: true })}>
        Make one
      </button>
    </span>
  );
}

/** The one look at a made password. It's gone with the dialog. */
export function MadePassword({ title, password, onClose }: { title: string; password: string; onClose: () => void }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  return (
    <Modal title={title} onClose={onClose}>
      <div className="callout warn" role="status">
        <span>Save this password now. It won't be shown again.</span>
      </div>
      <div className="token-box">
        <code className="mono">{password}</code>
        <button type="button" className="btn primary" onClick={() => void copyText(password).then(setCopied)}>
          {copied ? "Copied" : "Copy password"}
        </button>
      </div>
      {copied === false && <span className="small muted">Couldn't copy automatically. Copy the text above manually.</span>}
      <div className="actions">
        <button type="button" className="btn" onClick={onClose}>
          Done
        </button>
      </div>
    </Modal>
  );
}
