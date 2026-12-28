import { GlobalOverrides, GlobalSettings, type Token, type TokenScope, WEB_DEVICE_PREFIX } from "@baton/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, keys } from "../api.ts";
import { ChannelsSection } from "../components/ChannelsSection.tsx";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { copyText } from "../components/Copy.tsx";
import { DiskUseSection } from "../components/DiskUseSection.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { ErrorBox } from "../components/ErrorBox.tsx";
import { HooksSection } from "../components/HooksSection.tsx";
import { LinksSection } from "../components/LinksSection.tsx";
import { Modal } from "../components/Modal.tsx";
import { NotForYou } from "../components/Only.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { SecretsSection } from "../components/SecretsSection.tsx";
import { SettingsEditor } from "../components/SettingsEditor.tsx";
import { TableSkeleton } from "../components/Skeleton.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { UsersSection } from "../components/users/UsersSection.tsx";
import { useNow } from "../components/When.tsx";
import { ago, exactTimeWithZone } from "../format.ts";
import { useCan } from "../roles.ts";

const SHAPE_KEYS = Object.keys(GlobalSettings.shape) as string[];
const GLOBAL_KEYS = (() => {
  const keys = SHAPE_KEYS.filter((key) => key !== "agentUploadDir");
  const remoteIndex = keys.indexOf("remoteApi");
  keys.splice(remoteIndex + 1, 0, "agentUploadDir");
  return keys as (keyof GlobalSettings)[];
})();
type SettingsTab = "general" | "secrets" | "disk" | "hooks" | "devices" | "users" | "links" | "channels";

const TOKEN_ACCESS: readonly { value: TokenScope; label: string; description: string }[] = [
  {
    value: "agent",
    label: "Agent",
    description: "Can list runs, take over, and drive web pages, but cannot change settings, read secrets, or run shell commands.",
  },
  {
    value: "full",
    label: "Full",
    description: "Full control of Baton, including settings, hooks, browsers, and secrets.",
  },
];

function tabFromHash(): SettingsTab {
  const hash = window.location.hash.slice(1);
  return hash === "secrets" ||
    hash === "disk" ||
    hash === "hooks" ||
    hash === "devices" ||
    hash === "users" ||
    hash === "links" ||
    hash === "channels"
    ? hash
    : "general";
}

function NewTokenDialog({ onClose }: { onClose: () => void }) {
  const queries = useQueryClient();
  const [name, setName] = useState("");
  const [scope, setScope] = useState<TokenScope>("agent");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [created, setCreated] = useState<{ token: string; scope: TokenScope } | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyButton = useRef<HTMLButtonElement>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const alive = useRef(true);

  useEffect(() => {
    // Set here too: React's strict mode runs effects twice in development.
    alive.current = true;
    return () => {
      alive.current = false;
      clearTimeout(copyTimer.current);
    };
  }, []);

  useEffect(() => {
    if (created) copyButton.current?.focus();
  }, [created]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pending || !name.trim()) return;
    setPending(true);
    setError(null);
    try {
      const result = await api.call("tokens.create", { body: { name, scope } });
      void queries.invalidateQueries({ queryKey: keys.tokens });
      if (alive.current) setCreated({ token: result.token, scope: result.scope });
    } catch (err) {
      if (alive.current) setError(err);
    } finally {
      if (alive.current) setPending(false);
    }
  };

  const copy = () => {
    if (!created) return;
    void copyText(created.token).then((ok) => {
      if (!alive.current) return;
      if (ok) {
        setCopyFailed(false);
        setCopied(true);
        clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => setCopied(false), 1500);
      } else {
        setCopied(false);
        setCopyFailed(true);
      }
    });
  };

  if (created) {
    return (
      <Modal title="Token created" onClose={onClose}>
        <span className="sr-only" role="status" aria-live="polite">
          Token created. Save it now; it won't be shown again.
        </span>
        <div className="callout warn">
          <span>Save this token now. It won't be shown again.</span>
        </div>
        <div className="token-box">
          <code className="mono">{created.token}</code>
          <button ref={copyButton} type="button" className="btn primary" onClick={copy}>
            {copied ? "Copied" : "Copy token"}
          </button>
        </div>
        {copyFailed && <span className="small muted">Couldn't copy automatically. Copy the text above manually.</span>}
        <p className="small muted">
          {created.scope === "agent"
            ? "In your agent's MCP settings, add it to baton mcp as the environment variable BATON_TOKEN."
            : "Set BATON_TOKEN to this value for the CLI or HTTP API."}
        </p>
        <div className="actions">
          <button type="button" className="btn primary" onClick={onClose}>
            Done
          </button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title="New token" onClose={onClose}>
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
            autoComplete="off"
            spellCheck={false}
            placeholder="e.g. agent-1"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (error) setError(null);
            }}
          />
        </label>
        <fieldset className="setting-choices">
          <legend className="small">Access</legend>
          {TOKEN_ACCESS.map((opt) => (
            <label key={opt.value} className={`setting-choice${scope === opt.value ? " selected" : ""}`}>
              <input
                type="radio"
                name="token-access"
                value={opt.value}
                checked={scope === opt.value}
                onChange={() => setScope(opt.value)}
              />
              <span className="setting-choice-body">
                <span className="setting-choice-head">
                  <span className="setting-choice-label">{opt.label}</span>
                </span>
                <span className="muted small">{opt.description}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <ErrorBox error={error} />
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={!name.trim() || pending}>
            {pending ? "Creating…" : "Create token"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function SettingsPage() {
  const queries = useQueryClient();
  const now = useNow(30_000);
  const can = useCan();
  const [chosen, setTab] = useState<SettingsTab>(tabFromHash);
  // The global settings and the hooks are an admin's: someone else starts on the secrets.
  const hidden = (t: SettingsTab) =>
    (t === "general" && !can("settings.get")) ||
    (t === "hooks" && !can("hooks.list")) ||
    (t === "users" && !can("users.list")) ||
    (t === "links" && !can("links.list")) ||
    (t === "channels" && !can("channels.list"));
  const tab = hidden(chosen) ? "secrets" : chosen;
  // The global settings are where Settings opens without a tab, so only for the others was one asked for by name.
  const refusedTab = chosen !== "general" && hidden(chosen);
  const selectTab = (next: SettingsTab) => {
    setTab(next);
    const base = `${window.location.pathname}${window.location.search}`;
    window.history.replaceState(null, "", next === "general" ? base : `${base}#${next}`);
  };
  useEffect(() => {
    const onHashChange = () => setTab(tabFromHash());
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  // A link within the app to one of the tabs (the licence callout) changes the address without a `hashchange`.
  const hash = useRouterState({ select: (s) => s.location.hash });
  useEffect(() => {
    if (hash) setTab(tabFromHash());
  }, [hash]);
  const settings = useQuery({ queryKey: keys.settings, queryFn: () => api.call("settings.get"), enabled: can("settings.get") });
  const status = useQuery({ queryKey: keys.status, queryFn: () => api.call("status") });
  const hooks = useQuery({ queryKey: keys.hooks, queryFn: () => api.call("hooks.list"), enabled: can("hooks.list") });
  const tokens = useQuery({ queryKey: keys.tokens, queryFn: () => api.call("tokens.list") });
  const secrets = useQuery({
    queryKey: keys.secrets("global"),
    queryFn: () => api.call("secrets.list", { query: {} }),
  });

  const [createOpen, setCreateOpen] = useState(false);
  const [revoking, setRevoking] = useState<Token | null>(null);
  const newTokenRef = useRef<HTMLButtonElement>(null);
  const createOpener = useRef<HTMLElement | null>(null);
  const revokeOpener = useRef<HTMLElement | null>(null);
  const wasCreateOpen = useRef(false);
  const wasRevoking = useRef(false);

  const patch = useMutation({
    mutationFn: (body: { set?: GlobalOverrides; unset?: (keyof GlobalSettings)[] }) => api.call("settings.patch", { body }),
    onSuccess: async (updated) => {
      queries.setQueryData(keys.settings, updated);
      await queries.invalidateQueries({ queryKey: keys.settings });
      await queries.invalidateQueries({ queryKey: keys.status });
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api.call("tokens.revoke", { params: { id } }),
    onSuccess: async () => {
      await queries.invalidateQueries({ queryKey: keys.tokens });
      setRevoking(null);
    },
  });
  const closeCreate = useCallback(() => setCreateOpen(false), []);
  const closeRevoke = useCallback(() => setRevoking(null), []);
  const openCreate = (e: React.MouseEvent<HTMLButtonElement>) => {
    createOpener.current = e.currentTarget;
    setCreateOpen(true);
  };
  const openRevoke = (opener: HTMLElement, token: Token) => {
    revokeOpener.current = opener;
    revoke.reset();
    setRevoking(token);
  };

  useEffect(() => {
    if (wasCreateOpen.current && !createOpen) {
      const opener = createOpener.current;
      createOpener.current = null;
      (opener?.isConnected ? opener : newTokenRef.current)?.focus();
    }
    wasCreateOpen.current = createOpen;
  }, [createOpen]);

  useEffect(() => {
    const open = revoking !== null;
    if (wasRevoking.current && !open) {
      const opener = revokeOpener.current;
      revokeOpener.current = null;
      (opener?.isConnected ? opener : newTokenRef.current)?.focus();
    }
    wasRevoking.current = open;
  }, [revoking]);

  const s = settings.data;
  const hookCount = hooks.data?.length ?? 0;
  const tokenCount = tokens.data?.length ?? 0;
  const secretCount = secrets.data?.length ?? 0;

  // On a phone the tabs scroll sideways: the chosen one is brought into view, also once the counts have widened them.
  const tabs = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: not read, but each of them moves the tabs.
  useEffect(() => {
    tabs.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [tab, hookCount, tokenCount, secretCount]);

  if (refusedTab) return <NotForYou />;

  return (
    <div className="page">
      <PageHeader
        title="Settings"
        subtitle={
          can("settings.get")
            ? "Global defaults, secrets, disk use, event hooks, and signed-in devices."
            : "Secrets, disk use, and signed-in devices."
        }
      />

      <div ref={tabs} className="page-tabs" role="tablist" aria-label="Settings sections">
        {can("settings.get") && (
          <button type="button" role="tab" className="page-tab" aria-selected={tab === "general"} onClick={() => selectTab("general")}>
            General
          </button>
        )}
        <button type="button" role="tab" className="page-tab" aria-selected={tab === "secrets"} onClick={() => selectTab("secrets")}>
          <span>Secrets</span>
          {secretCount > 0 && <span className="count-pill num">{secretCount}</span>}
        </button>
        <button type="button" role="tab" className="page-tab" aria-selected={tab === "disk"} onClick={() => selectTab("disk")}>
          Disk use
        </button>
        {can("hooks.list") && (
          <button type="button" role="tab" className="page-tab" aria-selected={tab === "hooks"} onClick={() => selectTab("hooks")}>
            <span>Hooks</span>
            {hookCount > 0 && <span className="count-pill num">{hookCount}</span>}
          </button>
        )}
        <button type="button" role="tab" className="page-tab" aria-selected={tab === "devices"} onClick={() => selectTab("devices")}>
          <span>Devices &amp; tokens</span>
          {tokenCount > 0 && <span className="count-pill num">{tokenCount}</span>}
        </button>
        {can("channels.list") && (
          <button type="button" role="tab" className="page-tab" aria-selected={tab === "channels"} onClick={() => selectTab("channels")}>
            Channels
          </button>
        )}
        {can("users.list") && (
          <button type="button" role="tab" className="page-tab" aria-selected={tab === "users"} onClick={() => selectTab("users")}>
            Users
          </button>
        )}
        {can("links.list") && (
          <button type="button" role="tab" className="page-tab" aria-selected={tab === "links"} onClick={() => selectTab("links")}>
            Links
          </button>
        )}
      </div>

      <ErrorBox error={settings.error ?? patch.error} />

      {tab === "users" && <UsersSection />}

      {tab === "links" && <LinksSection />}

      {tab === "channels" && <ChannelsSection />}

      {tab === "general" && (
        <section className="section" aria-label="General settings">
          {settings.isLoading && !s && <TableSkeleton rows={5} label="Loading settings" />}
          {s && (
            <SettingsEditor
              grouped
              schema={GlobalOverrides}
              rows={GLOBAL_KEYS.map((key) => ({ key, value: s.effective[key], setHere: key in s.stored }))}
              display={status.data?.display}
              openBrowsers={status.data?.browsers.open}
              onSet={(set) => patch.mutateAsync({ set })}
              onUnset={(key) => patch.mutateAsync({ unset: GLOBAL_KEYS.filter((k) => k === key) })}
            />
          )}
        </section>
      )}

      {tab === "secrets" && <SecretsSection scope="global" />}

      {tab === "disk" && (
        <DiskUseSection
          retentionDays={s?.effective.retentionDays}
          onEditRetention={can("settings.patch") ? () => selectTab("general") : undefined}
        />
      )}

      {tab === "hooks" && <HooksSection embedded />}

      {tab === "devices" && (
        <section className="section" aria-label="Signed-in devices and tokens">
          <div className="section-head">
            <p className="muted small section-desc">Signed-in web devices and API tokens. Revoking one signs it out immediately.</p>
            <button ref={newTokenRef} type="button" className="btn primary" onClick={openCreate}>
              + New token
            </button>
          </div>
          {tokens.error && (
            <div className="stack tight">
              <ErrorBox error={tokens.error} />
              <div>
                <button
                  type="button"
                  className="btn small"
                  disabled={tokens.isFetching}
                  onClick={() => {
                    void tokens.refetch();
                  }}
                >
                  Retry
                </button>
              </div>
            </div>
          )}
          {tokens.isLoading && !tokens.data && <TableSkeleton rows={3} label="Loading tokens" />}
          {tokens.data && tokens.data.length === 0 && !tokens.error && (
            <EmptyState
              icon="key"
              title="No active tokens"
              description="Signed-in devices and API tokens appear here."
              action={
                <button type="button" className="btn small primary" onClick={openCreate}>
                  + New token
                </button>
              }
            />
          )}
          {tokens.data && tokens.data.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Access</th>
                    <th>Created</th>
                    <th>Last used</th>
                    <th className="col-actions">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {tokens.data.map((t) => {
                    const webDevice = t.name.startsWith(WEB_DEVICE_PREFIX);
                    return (
                      <tr key={t.id}>
                        <td>
                          <div className="row">
                            <b className="token-name" title={t.name}>
                              {t.name}
                            </b>
                            {webDevice && <span className="mini-tag">Web device</span>}
                          </div>
                        </td>
                        <td>{t.scope === "agent" ? <span className="pill open">Agent</span> : <span className="mini-tag">Full</span>}</td>
                        <td className="small">
                          <Tooltip label={ago(t.createdAt, now)}>{exactTimeWithZone(t.createdAt)}</Tooltip>
                        </td>
                        <td className="small">
                          {t.lastUsedAt ? (
                            <Tooltip label={ago(t.lastUsedAt, now)}>{exactTimeWithZone(t.lastUsedAt)}</Tooltip>
                          ) : (
                            <span className="muted">Never</span>
                          )}
                        </td>
                        <td className="col-actions">
                          <button type="button" className="btn small ghost danger" onClick={(e) => openRevoke(e.currentTarget, t)}>
                            Revoke
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {createOpen && <NewTokenDialog onClose={closeCreate} />}
      {revoking && (
        <ConfirmDialog
          title={`Revoke ${revoking.name}?`}
          message={
            revoking.name.startsWith(WEB_DEVICE_PREFIX)
              ? "This signs that device out immediately."
              : "This token stops working immediately."
          }
          cancelLabel="Keep"
          confirmLabel={revoke.isPending ? "Revoking…" : "Revoke"}
          danger
          busy={revoke.isPending}
          error={revoke.error}
          onConfirm={() => revoke.mutate(revoking.id)}
          onClose={closeRevoke}
        />
      )}
    </div>
  );
}
