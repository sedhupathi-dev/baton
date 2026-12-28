import { ApiError, type SecretScope, type SecretSummary } from "@baton/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorText, keys } from "../api.ts";
import { ago, exactTimeWithZone } from "../format.ts";
import { useCan } from "../roles.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { ErrorBox } from "./ErrorBox.tsx";
import { Icon } from "./Icon.tsx";
import { Modal } from "./Modal.tsx";
import { TableSkeleton } from "./Skeleton.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { useNow } from "./When.tsx";

type ScopeProps = { scope: "global" } | { scope: "group" | "profile"; name: string };
type DialogKind = "add" | "edit" | "override";
type DialogState = { kind: "add" } | { kind: "edit" | "override"; secret: SecretSummary };

const HTTP_WARNING = "Plain HTTP sends secrets unencrypted. Only use http:// for this machine or a private network.";

function isKeyError(err: unknown): boolean {
  const keyLike = /\bkey\b|BATON_SECRET_KEY|secret\.key|encrypt|decrypt/i;
  if (err instanceof ApiError) return err.code === "internal" && keyLike.test(err.message);
  if (err instanceof Error) return keyLike.test(err.message);
  return false;
}

function scopeFilter(scope: SecretScope, name: string | undefined): { group?: string; profile?: string } {
  if (scope === "group" && name !== undefined) return { group: name };
  if (scope === "profile" && name !== undefined) return { profile: name };
  return {};
}

function SitesCell({ sites }: { sites: string[] }) {
  if (sites.length === 0) {
    return (
      <Tooltip label={<span className="small muted">Scripts only</span>}>
        No sites set — scripts can use ctx.secret, but Baton won't fill this in for an agent.
      </Tooltip>
    );
  }
  const shown = sites.slice(0, 2);
  const rest = sites.slice(2);
  return (
    <span className="row">
      {shown.map((site) => (
        <span key={site} className={site.toLowerCase().startsWith("http://") ? "pill warn mono" : "mini-tag mono"}>
          {site}
        </span>
      ))}
      {rest.length > 0 && (
        <Tooltip label={`+${rest.length} more`}>
          <span className="mono">{rest.join(", ")}</span>
        </Tooltip>
      )}
    </span>
  );
}

function SecretDialog({
  scope,
  scopeName,
  kind,
  secret,
  onClose,
  onSaved,
  onKeyError,
}: {
  scope: SecretScope;
  scopeName: string | undefined;
  kind: DialogKind;
  secret?: SecretSummary;
  onClose: () => void;
  onSaved: (warnings: string[]) => void;
  onKeyError: (message: string) => void;
}) {
  const edit = kind === "edit";
  const locked = kind !== "add";
  const [name, setName] = useState(secret?.name ?? "");
  const [value, setValue] = useState("");
  const [shown, setShown] = useState(false);
  const [sitesText, setSitesText] = useState(edit ? (secret?.sites ?? []).join("\n") : "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const alive = useRef(true);

  useEffect(() => {
    // Set here too: React's strict mode runs effects twice in development.
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const hasHttp = sitesText.split(/\r?\n/).some((line) => /^http:\/\//i.test(line.trim()));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (pending || !trimmedName || (!edit && value === "")) return;
    setPending(true);
    setError(null);
    const sites = sitesText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const body = {
      name: trimmedName,
      ...scopeFilter(scope, scopeName),
      sites,
      ...(edit && value === "" ? {} : { value }),
    };
    try {
      const result = await api.call("secrets.set", { body });
      if (!alive.current) return;
      setValue("");
      setPending(false);
      onSaved(result.warnings);
    } catch (err) {
      if (!alive.current) return;
      setPending(false);
      setError(err);
      if (isKeyError(err)) onKeyError(errorText(err));
    }
  };

  return (
    <Modal title={edit ? `Edit ${secret?.name ?? name}` : "Add secret"} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          void submit(e);
        }}
      >
        <label className="field">
          Name
          <input
            type="text"
            required
            readOnly={locked}
            autoComplete="off"
            spellCheck={false}
            placeholder="e.g. acct-a-password"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (error) setError(null);
            }}
          />
        </label>
        <div className="row secret-value-row">
          <label className="field">
            {edit ? "New value (optional)" : "Value"}
            <input
              type={shown ? "text" : "password"}
              required={!edit}
              autoComplete="new-password"
              spellCheck={false}
              placeholder={edit ? "Leave blank to keep current value" : "Enter secret value"}
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                if (error) setError(null);
              }}
            />
          </label>
          <button
            type="button"
            className="btn small ghost"
            aria-pressed={shown}
            aria-label={shown ? "Hide value" : "Show value"}
            onClick={() => setShown((s) => !s)}
          >
            {shown ? "Hide" : "Show"}
          </button>
        </div>
        <span className="small muted">Saved values are never shown again. Enter a new value to replace it later.</span>
        <label className="field">
          Allowed sites (one per line)
          <textarea
            rows={3}
            autoComplete="off"
            spellCheck={false}
            placeholder={"https://app.example.com\nhttps://*.example.com"}
            value={sitesText}
            onChange={(e) => {
              setSitesText(e.target.value);
              if (error) setError(null);
            }}
          />
        </label>
        <span className="small muted">
          Leave blank for scripts only (ctx.secret). Without a site, Baton won't fill this secret in for an agent.
        </span>
        {hasHttp && (
          <div className="callout warn" role="status">
            {HTTP_WARNING}
          </div>
        )}
        <ErrorBox error={error} />
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={pending || !name.trim() || (!edit && value === "")}>
            {pending ? "Saving…" : "Save secret"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function SecretsSection(props: ScopeProps) {
  const can = useCan();
  const scope = props.scope;
  const scopeName = scope === "global" ? undefined : props.name;
  const filter = scopeFilter(scope, scopeName);
  const queries = useQueryClient();
  const now = useNow(30_000);
  const secrets = useQuery({
    queryKey: keys.secrets(scope, scopeName),
    queryFn: () => api.call("secrets.list", { query: filter }),
  });
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [deleting, setDeleting] = useState<SecretSummary | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [keyError, setKeyError] = useState<string | null>(null);
  const remove = useMutation({
    mutationFn: (secret: SecretSummary) =>
      api.call("secrets.delete", {
        params: { name: secret.name },
        query: scopeFilter(secret.scope, secret.scopeName ?? undefined),
      }),
    onSuccess: async () => {
      await queries.invalidateQueries({ queryKey: keys.allSecrets });
      setDeleting(null);
    },
  });
  const addRef = useRef<HTMLButtonElement>(null);
  const dialogOpener = useRef<HTMLElement | null>(null);
  const deleteOpener = useRef<HTMLElement | null>(null);
  const wasDialogOpen = useRef(false);
  const wasDeleting = useRef(false);

  const closeDialog = useCallback(() => setDialog(null), []);
  const openAdd = (e: React.MouseEvent<HTMLButtonElement>) => {
    dialogOpener.current = e.currentTarget;
    setWarnings([]);
    setDialog({ kind: "add" });
  };
  const openEdit = (opener: HTMLElement, secret: SecretSummary) => {
    dialogOpener.current = opener;
    setWarnings([]);
    setDialog({ kind: "edit", secret });
  };
  const openOverride = (opener: HTMLElement, secret: SecretSummary) => {
    dialogOpener.current = opener;
    setWarnings([]);
    setDialog({ kind: "override", secret });
  };
  const openDelete = (opener: HTMLElement, secret: SecretSummary) => {
    deleteOpener.current = opener;
    remove.reset();
    setWarnings([]);
    setDeleting(secret);
  };
  const saved = useCallback(
    (next: string[]) => {
      setWarnings(next);
      setKeyError(null);
      setDialog(null);
      void queries.invalidateQueries({ queryKey: keys.allSecrets });
    },
    [queries],
  );

  useEffect(() => {
    const open = dialog !== null;
    if (wasDialogOpen.current && !open) {
      const opener = dialogOpener.current;
      dialogOpener.current = null;
      const target = opener?.isConnected ? opener : addRef.current;
      target?.focus();
    }
    wasDialogOpen.current = open;
  }, [dialog]);

  useEffect(() => {
    const open = deleting !== null;
    if (wasDeleting.current && !open) {
      const opener = deleteOpener.current;
      deleteOpener.current = null;
      const target = opener?.isConnected ? opener : addRef.current;
      target?.focus();
    }
    wasDeleting.current = open;
  }, [deleting]);

  const data = secrets.data;
  const description =
    scope === "global"
      ? "Encrypted passwords and keys. Scripts can read them; agents can only have them filled in on the allowed sites."
      : "Overrides apply here; inherited secrets from group or global also apply.";
  // The list doesn't say whether a secret set here hides an inherited one, so the text covers both.
  const deleteMessage =
    scope === "global"
      ? "Scripts and agents using this secret will fail until it's added again."
      : "Removes the secret set here. If an inherited secret has the same name, that one applies again; otherwise scripts and agents using it will fail.";

  return (
    <section
      className="section"
      aria-label={scope === "global" ? "Secrets" : undefined}
      aria-labelledby={scope === "global" ? undefined : "secrets-title"}
    >
      <div className="section-head">
        <div className="section-title-group">
          {scope !== "global" && <h2 id="secrets-title">Secrets</h2>}
          <p className="muted small section-desc">{description}</p>
        </div>
        <button ref={addRef} type="button" className="btn primary" disabled={keyError !== null} onClick={openAdd}>
          + Add secret
        </button>
      </div>

      {warnings.length > 0 && (
        <div className="callout warn" role="status">
          {warnings.map((warning) => (
            <span key={warning}>{warning}</span>
          ))}
        </div>
      )}

      {keyError !== null && (
        <div className="callout bad" role="alert">
          <div className="callout-head">
            <span className="callout-icon">
              <Icon name="lock" size={16} />
            </span>
            <div className="callout-text">
              <h2>Secrets unavailable</h2>
              <span>{keyError}</span>
              <span className="small muted">Check BATON_SECRET_KEY or BATON_HOME/secret.key, then retry.</span>
            </div>
          </div>
          <div>
            <button
              type="button"
              className="btn small"
              onClick={() => {
                setKeyError(null);
                void secrets.refetch();
              }}
            >
              Retry
            </button>
          </div>
        </div>
      )}

      {secrets.error && (
        <div className="stack tight">
          <ErrorBox error={secrets.error} />
          <div>
            <button
              type="button"
              className="btn small"
              disabled={secrets.isFetching}
              onClick={() => {
                void secrets.refetch();
              }}
            >
              Retry
            </button>
          </div>
        </div>
      )}

      {secrets.isLoading && !data && <TableSkeleton rows={3} label="Loading secrets" />}

      {data && data.length === 0 && !secrets.error && (
        <EmptyState
          icon="lock"
          title="No secrets yet"
          description="Store passwords and keys here instead of in scripts. Agents can have them filled in without seeing them."
          action={
            <button type="button" className="btn small primary" disabled={keyError !== null} onClick={openAdd}>
              + Add secret
            </button>
          }
        />
      )}

      {data && data.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Sites</th>
                <th>Changed</th>
                <th>Last used</th>
                <th className="col-actions">Actions</th>
              </tr>
            </thead>
            <tbody>
              {data.map((s) => (
                <tr key={`${s.scope}:${s.name}`}>
                  <td>
                    <div className="row">
                      <b className="token-name" title={s.name}>
                        {s.name}
                      </b>
                      {!s.inherited && scope !== "global" && <span className="pill open">set here</span>}
                      {s.inherited && <span className="mini-tag">{s.scope === "group" ? "from group" : "from global"}</span>}
                    </div>
                  </td>
                  <td className="small">
                    <SitesCell sites={s.sites} />
                  </td>
                  <td className="small">
                    <Tooltip label={ago(s.updatedAt, now)}>{exactTimeWithZone(s.updatedAt)}</Tooltip>
                  </td>
                  <td className="small">
                    {s.lastUsedAt ? (
                      <Tooltip label={ago(s.lastUsedAt, now)}>{exactTimeWithZone(s.lastUsedAt)}</Tooltip>
                    ) : (
                      <span className="muted">Never</span>
                    )}
                  </td>
                  <td className="col-actions">
                    <div className="row-actions">
                      {s.inherited ? (
                        <button type="button" className="btn small ghost" onClick={(e) => openOverride(e.currentTarget, s)}>
                          Override
                        </button>
                      ) : (
                        <>
                          <button type="button" className="btn small ghost" onClick={(e) => openEdit(e.currentTarget, s)}>
                            Edit
                          </button>
                          {can("secrets.delete") && (
                            <button type="button" className="btn small ghost danger" onClick={(e) => openDelete(e.currentTarget, s)}>
                              Delete
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {dialog && (
        <SecretDialog
          scope={scope}
          scopeName={scopeName}
          kind={dialog.kind}
          {...(dialog.kind === "add" ? {} : { secret: dialog.secret })}
          onClose={closeDialog}
          onSaved={saved}
          onKeyError={setKeyError}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title={`Delete ${deleting.name}?`}
          message={deleteMessage}
          cancelLabel="Keep"
          confirmLabel={remove.isPending ? "Deleting…" : "Delete"}
          danger
          busy={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate(deleting)}
          onClose={() => setDeleting(null)}
        />
      )}
    </section>
  );
}
