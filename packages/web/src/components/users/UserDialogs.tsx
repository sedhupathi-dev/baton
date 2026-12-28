/**
 * Adding and changing users. Passwords are held only here, in the dialog's own state, and sent with `useAction`, so
 * nothing of them is left once the dialog closes. Refusals show in the dialog, in the server's words.
 */
import type { User, UserRole } from "@baton/shared";
import { useState } from "react";
import { api } from "../../api.ts";
import { ConfirmDialog } from "../ConfirmDialog.tsx";
import { ErrorBox } from "../ErrorBox.tsx";
import { Modal } from "../Modal.tsx";
import { useAction } from "../useAction.ts";
import { MadePassword, type NewPassword, PasswordField } from "./PasswordField.tsx";
import { ROLES } from "./roles.ts";

type Props = { onClose: () => void; onChanged: () => void };

const NO_PASSWORD: NewPassword = { value: "", made: false };

function RoleChoices({ role, onChange }: { role: UserRole; onChange: (role: UserRole) => void }) {
  return (
    <fieldset className="setting-choices">
      <legend className="small">Role</legend>
      {ROLES.map((opt) => (
        <label key={opt.value} className={`setting-choice${role === opt.value ? " selected" : ""}`}>
          <input type="radio" name="user-role" value={opt.value} checked={role === opt.value} onChange={() => onChange(opt.value)} />
          <span className="setting-choice-body">
            <span className="setting-choice-head">
              <span className="setting-choice-label">{opt.label}</span>
            </span>
            <span className="muted small">{opt.description}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

function Buttons({
  busy,
  disabled,
  label,
  working,
  onClose,
}: {
  busy: boolean;
  disabled: boolean;
  label: string;
  working: string;
  onClose: () => void;
}) {
  return (
    <div className="actions">
      <button type="button" className="btn" onClick={onClose}>
        Cancel
      </button>
      <button type="submit" className="btn primary" disabled={busy || disabled}>
        {busy ? working : label}
      </button>
    </div>
  );
}

export function AddUserDialog({ needsLicence, onClose, onChanged }: Props & { needsLicence: boolean }) {
  const [name, setName] = useState("");
  const [role, setRole] = useState<UserRole>("operator");
  const [password, setPassword] = useState(NO_PASSWORD);
  const [made, setMade] = useState<{ name: string; password: string } | null>(null);
  const { busy, error, setError, run } = useAction();

  if (made) return <MadePassword title={`${made.name} was added`} password={made.password} onClose={onClose} />;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const body = { name: name.trim(), role, password: password.value };
    if (!(await run(() => api.call("users.create", { body })))) return;
    onChanged();
    if (!password.made) return onClose();
    setPassword(NO_PASSWORD);
    setMade({ name: body.name, password: body.password });
  };

  return (
    <Modal title="Add user" onClose={onClose} size="medium">
      {needsLicence && (
        <div className="callout info">
          <span>More than one user needs a team licence. Enter a key below first.</span>
        </div>
      )}
      <form className="stack" method="post" onSubmit={(e) => void submit(e)}>
        <label className="field">
          Name
          <input
            type="text"
            required
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
          />
        </label>
        <RoleChoices role={role} onChange={setRole} />
        <PasswordField label="Password" password={password} onChange={setPassword} />
        <ErrorBox error={error} />
        <Buttons busy={busy} disabled={!name.trim() || !password.value} label="Add user" working="Adding…" onClose={onClose} />
      </form>
    </Modal>
  );
}

export function RoleDialog({ user, onClose, onChanged }: Props & { user: User }) {
  const [role, setRole] = useState<UserRole>(user.role);
  const { busy, error, run } = useAction();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!(await run(() => api.call("users.update", { params: { name: user.name }, body: { role } })))) return;
    onChanged();
    onClose();
  };
  return (
    <Modal title={`Role of ${user.name}`} onClose={onClose} size="medium">
      <p className="modal-copy">A new role signs their browsers out. API tokens stay, with what the new role allows.</p>
      <form className="stack" onSubmit={(e) => void submit(e)}>
        <RoleChoices role={role} onChange={setRole} />
        <ErrorBox error={error} />
        <Buttons busy={busy} disabled={role === user.role} label="Change role" working="Changing…" onClose={onClose} />
      </form>
    </Modal>
  );
}

export function NewPasswordDialog({ user, onClose, onChanged }: Props & { user: User }) {
  const [password, setPassword] = useState(NO_PASSWORD);
  const [made, setMade] = useState<string | null>(null);
  const { busy, error, setError, run } = useAction();

  if (made) return <MadePassword title={`New password for ${user.name}`} password={made} onClose={onClose} />;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const { value } = password;
    if (!(await run(() => api.call("users.update", { params: { name: user.name }, body: { password: value } })))) return;
    onChanged();
    if (!password.made) return onClose();
    setPassword(NO_PASSWORD);
    setMade(value);
  };
  return (
    <Modal title={`New password for ${user.name}`} onClose={onClose}>
      <p className="modal-copy">A new password signs their browsers out. API tokens stay.</p>
      <form className="stack" method="post" onSubmit={(e) => void submit(e)}>
        <PasswordField
          label="New password"
          password={password}
          onChange={(next) => {
            setPassword(next);
            setError(null);
          }}
        />
        <ErrorBox error={error} />
        <Buttons busy={busy} disabled={!password.value} label="Set password" working="Saving…" onClose={onClose} />
      </form>
    </Modal>
  );
}

/** Disabling and deleting both stop what someone is doing, so they ask first. */
export function EndUserDialog({ user, action, onClose, onChanged }: Props & { user: User; action: "disable" | "delete" }) {
  const { busy, error, run } = useAction();
  const confirm = async () => {
    const params = { name: user.name };
    const done = await run(() =>
      action === "delete" ? api.call("users.delete", { params }) : api.call("users.update", { params, body: { disabled: true } }),
    );
    if (!done) return;
    onChanged();
    onClose();
  };
  return (
    <ConfirmDialog
      title={action === "delete" ? `Delete ${user.name}?` : `Disable ${user.name}?`}
      message={
        action === "delete"
          ? `${user.name}'s browsers and tokens stop at once, and the tokens are deleted. Runs keep the name.`
          : `${user.name}'s browsers and tokens stop at once.`
      }
      confirmLabel={action === "delete" ? "Delete" : "Disable"}
      danger
      busy={busy}
      error={error}
      onConfirm={() => void confirm()}
      onClose={onClose}
    />
  );
}
