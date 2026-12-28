import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../api.ts";
import { clearClaims } from "../claims.ts";
import { useMe } from "../roles.ts";
import { ErrorBox } from "./ErrorBox.tsx";
import { Icon } from "./Icon.tsx";
import { Menu } from "./Menu.tsx";
import { Modal } from "./Modal.tsx";
import { useAction } from "./useAction.ts";

/** What's typed lives only as long as the dialog: it's gone with it. */
function ChangePasswordDialog({ onClose }: { onClose: () => void }) {
  const [old, setOld] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [changed, setChanged] = useState(false);
  const { busy, error, setError, run } = useAction();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password !== again) return setError(new Error("The two new passwords differ."));
    if (!(await run(() => api.call("me.password", { body: { old, password } })))) return;
    setOld("");
    setPassword("");
    setAgain("");
    setChanged(true);
  };
  const field = (label: string, value: string, set: (v: string) => void, autoComplete: string) => (
    <label className="field">
      {label}
      <input
        type="password"
        required
        autoComplete={autoComplete}
        value={value}
        onChange={(e) => {
          set(e.target.value);
          setError(null);
        }}
      />
    </label>
  );

  return (
    <Modal title="Change password" onClose={onClose}>
      {changed ? (
        <>
          <p className="modal-copy" role="status">
            Password changed. Your other browsers are signed out.
          </p>
          <div className="actions">
            <button type="button" className="btn primary" onClick={onClose}>
              Done
            </button>
          </div>
        </>
      ) : (
        <form className="stack" method="post" onSubmit={(e) => void submit(e)}>
          {field("Current password", old, setOld, "current-password")}
          {field("New password", password, setPassword, "new-password")}
          {field("New password again", again, setAgain, "new-password")}
          <ErrorBox error={error} />
          <div className="actions">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn primary" disabled={busy || !old || !password || !again}>
              {busy ? "Changing…" : "Change password"}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}

/** Who is signed in, with the way to change the password and to sign out. */
export function AccountMenu() {
  const { name, role } = useMe();
  const queries = useQueryClient();
  const navigate = useNavigate();
  const [changing, setChanging] = useState(false);
  const signOut = useAction();

  const leave = () =>
    signOut.run(async () => {
      await api.call("session.delete");
      clearClaims();
      queries.clear();
      await navigate({ to: "/login" });
    });

  return (
    <div className="account">
      <Menu
        className="account-button"
        items={[
          ...(name === null ? [] : [{ label: "Change password", onSelect: () => setChanging(true) }]),
          { label: "Sign out", onSelect: () => void leave() },
        ]}
      >
        <span className="account-who">
          <b title={name ?? undefined}>{name ?? "Signed in"}</b>
          <span className="muted small">{role}</span>
        </span>
        <Icon name="more" size={16} />
      </Menu>
      <ErrorBox error={signOut.error} />
      {changing && createPortal(<ChangePasswordDialog onClose={() => setChanging(false)} />, document.body)}
    </div>
  );
}
