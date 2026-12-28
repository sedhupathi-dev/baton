import { ApiError } from "@baton/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { api } from "../api.ts";
import { clearClaims } from "../claims.ts";
import { ErrorBox } from "../components/ErrorBox.tsx";
import { Logo } from "../components/Logo.tsx";
import { clearSignInNotice, consumePostLoginHref, getSignInNotice } from "../router.tsx";

export function LoginPage() {
  const navigate = useNavigate();
  const queries = useQueryClient();
  const [name, setName] = useState("");
  const [needsName, setNeedsName] = useState(false);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<unknown>(() => getSignInNotice() && new Error(getSignInNotice() ?? ""));
  const [busy, setBusy] = useState(false);
  const nameField = useRef<HTMLInputElement>(null);

  return (
    <div className="login-wrap">
      <form
        className="card login-card"
        // Were the script not to run, a password must never end up in the address.
        method="post"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            await api.call("session.create", { body: { password, ...(needsName ? { user: name.trim() } : {}) } });
            clearSignInNotice();
            clearClaims();
            queries.clear();
            const next = consumePostLoginHref();
            await (next ? navigate({ href: next }) : navigate({ to: "/runs", search: {} }));
          } catch (err) {
            setError(err);
            if (err instanceof ApiError && (err.details as { needsName?: boolean } | undefined)?.needsName) {
              setNeedsName(true);
              // After the field is there.
              setTimeout(() => nameField.current?.focus());
            }
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="login-head">
          <div className="brand login-brand">
            <Logo />
          </div>
          <span className="muted small">Sign in to manage runs and browser profiles.</span>
        </div>
        {needsName && (
          <label className="field">
            Name
            <input
              ref={nameField}
              type="text"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (error) setError(null);
              }}
            />
          </label>
        )}
        <label className="field">
          Password
          <input
            type="password"
            autoComplete="current-password"
            // biome-ignore lint/a11y/noAutofocus: login page's sole primary field
            autoFocus
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              if (error) setError(null);
            }}
          />
        </label>
        <ErrorBox error={error} />
        <button type="submit" className="btn primary" disabled={busy || !password || (needsName && !name.trim())}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
        <span className="muted small">Stays signed in on this device while you keep using it, or until you sign out.</span>
      </form>
    </div>
  );
}
