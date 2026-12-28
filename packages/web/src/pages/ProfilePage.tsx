import { formatProxy, type ProfileDetail, parseProxy, SCOPED_KEYS, ScopedOverrides } from "@baton/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { api, keys } from "../api.ts";
import { BackButton } from "../components/BackButton.tsx";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { ErrorBox } from "../components/ErrorBox.tsx";
import { Icon } from "../components/Icon.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { SecretsSection } from "../components/SecretsSection.tsx";
import { SettingsEditor } from "../components/SettingsEditor.tsx";
import { TableSkeleton } from "../components/Skeleton.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { useOpenBrowser } from "../components/useOpenBrowser.tsx";
import { useNow } from "../components/When.tsx";
import { ago, exactTimeWithZone } from "../format.ts";

export function ProfilePage({ name }: { name: string }) {
  const queries = useQueryClient();
  const navigate = useNavigate();
  const now = useNow(30_000);
  const profile = useQuery({
    queryKey: keys.profile(name),
    queryFn: () => api.call("profiles.get", { params: { name } }),
    refetchInterval: 10_000,
  });
  const groups = useQuery({ queryKey: keys.groups, queryFn: () => api.call("groups.list") });
  const opener = useOpenBrowser();
  const [confirmDelete, setConfirmDelete] = useState(false);

  const refresh = async () => {
    await queries.invalidateQueries({ queryKey: keys.profile(name) });
    await queries.invalidateQueries({ queryKey: keys.profiles });
  };
  const patch = useMutation({
    mutationFn: (body: Parameters<typeof patchBody>[0]) => api.call("profiles.patch", { params: { name }, body: patchBody(body) }),
    onSuccess: refresh,
  });
  const close = useMutation({ mutationFn: () => api.call("browser.close", { params: { name } }), onSettled: refresh });
  const remove = useMutation({
    mutationFn: () => api.call("profiles.delete", { params: { name } }),
    onSuccess: async () => {
      await queries.invalidateQueries({ queryKey: keys.profiles });
      await queries.invalidateQueries({ queryKey: keys.groups });
      await navigate({ to: "/profiles" });
    },
  });

  const p = profile.data;
  return (
    <div className="page">
      <PageHeader
        breadcrumb={
          <nav className="crumbs small" aria-label="Breadcrumb">
            <BackButton to="/profiles" />
            <Link to="/profiles">Profiles</Link>
            <Icon name="chevron" size={12} />
            <span className="crumb-current">{name}</span>
          </nav>
        }
        title={
          <span className="row">
            <span>{name}</span>
            {p && (
              <span className={`pill ${p.browser ? (p.browser.overLimit ? "warn" : "open") : ""}`}>
                {p.browser ? (p.browser.overLimit ? "over limit" : "open") : "closed"}
              </span>
            )}
          </span>
        }
        actions={
          <>
            {p?.browser ? (
              <>
                <Link className="btn primary" to="/profiles/$name/live" params={{ name }} search={{}}>
                  <Icon name="browser" size={14} />
                  View browser
                </Link>
                <button type="button" className="btn" disabled={close.isPending} onClick={() => close.mutate()}>
                  {close.isPending ? "Closing…" : "Close browser"}
                </button>
              </>
            ) : (
              <button type="button" className="btn primary" disabled={!p || opener.pending} onClick={() => opener.open(name)}>
                <Icon name="browser" size={14} />
                Open browser
              </button>
            )}
            <Link className="btn" to="/runs" search={{ profile: name }}>
              Runs
            </Link>
            <button
              type="button"
              className="btn ghost danger"
              disabled={!!p?.browser}
              title={p?.browser ? "Close the browser first" : undefined}
              onClick={() => setConfirmDelete(true)}
            >
              Delete
            </button>
          </>
        }
      />

      <ErrorBox error={profile.error ?? patch.error ?? close.error ?? opener.error ?? remove.error} />

      {profile.isLoading && !p && <TableSkeleton rows={4} label="Loading profile" />}

      {p && (
        <>
          <section className="card" aria-label="Profile summary">
            <div className="summary-bar">
              <div className="summary-item">
                <span className="muted small">Group</span>
                <select aria-label="Group" value={p.group} onChange={(e) => patch.mutate({ group: e.target.value })}>
                  {(groups.data ?? []).map((g) => (
                    <option key={g.name} value={g.name}>
                      {g.name}
                    </option>
                  ))}
                </select>
                <Link className="small muted" to="/groups/$name" params={{ name: p.group }}>
                  View group
                </Link>
              </div>
              <span className="muted small">
                Created <Tooltip label={ago(p.createdAt, now)}>{exactTimeWithZone(p.createdAt)}</Tooltip>
              </span>
            </div>
            <div className="muted small">
              {p.browser ? (
                <>
                  Browser <b>{p.browser.state}</b> since{" "}
                  <Tooltip label={ago(p.browser.openedAt, now)}>{exactTimeWithZone(p.browser.openedAt)}</Tooltip>, pid{" "}
                  <span className="mono">{p.browser.pid ?? "—"}</span>, {p.browser.holders.length}{" "}
                  {p.browser.holders.length === 1 ? "hold" : "holds"}.
                </>
              ) : (
                "The browser is closed. Its logins and cookies stay in the profile."
              )}
            </div>
          </section>

          <section className="section" aria-labelledby="profile-settings">
            <div className="section-head">
              <h2 id="profile-settings">Settings</h2>
              <span className="muted small">Overrides apply only to this profile; reset to inherit from group or global settings.</span>
            </div>
            <ProxyNotice profile={p} />
            <SettingsEditor
              schema={ScopedOverrides}
              rows={SCOPED_KEYS.map((key) => ({
                key,
                value: p.effective[key].value,
                source: p.effective[key].source,
                setHere: p.effective[key].source === "profile",
                // This list adds up over the levels, so only the profile's own part is edited here.
                ...(key === "redactSelectors"
                  ? {
                      value: p.settings.redactSelectors ?? [],
                      inherited: p.effective.redactSelectors.value.filter((s) => !p.settings.redactSelectors?.includes(s)),
                    }
                  : {}),
              }))}
              onSet={(set, unset) => patch.mutateAsync({ set, ...(unset ? { unset } : {}) })}
              onUnset={(key) => patch.mutateAsync({ unset: [key] })}
            />
          </section>

          <SecretsSection scope="profile" name={name} />
        </>
      )}

      {opener.dialog}
      {confirmDelete && (
        <ConfirmDialog
          title={`Delete ${name}?`}
          message="Its browser data, including logins, goes to the trash. You can restore it from there until it's purged."
          cancelLabel="Keep"
          confirmLabel={remove.isPending ? "Moving…" : "Move to trash"}
          danger
          busy={remove.isPending}
          onConfirm={() => remove.mutate()}
          onClose={() => setConfirmDelete(false)}
        />
      )}
    </div>
  );
}

/** Says, while the browser is open, how it goes out: a change to the proxy only applies when it opens next. */
function ProxyNotice({ profile: { browser, effective } }: { profile: ProfileDetail }) {
  const set = effective.proxy.value;
  if (!browser || (set === null && !browser.proxy)) return null;
  const same = set !== null && browser.proxy === formatProxy(parseProxy(set));
  return (
    <div className={`callout ${same ? "info" : "warn"}`} role="status">
      {browser.proxy ? (
        <>
          The open browser goes through <span className="mono">{browser.proxy}</span>.
        </>
      ) : (
        "The open browser goes out directly, without the proxy."
      )}{" "}
      A change to the proxy applies when the browser opens next{same ? "." : ": close it and open it again."}
    </div>
  );
}

/** The patch body: typed settings, keys to reset, or a new group. */
function patchBody(b: { set?: ScopedOverrides; unset?: string[]; group?: string }) {
  const unset = b.unset?.filter((k): k is (typeof SCOPED_KEYS)[number] => (SCOPED_KEYS as readonly string[]).includes(k));
  return { ...(b.set ? { set: b.set } : {}), ...(unset ? { unset } : {}), ...(b.group ? { group: b.group } : {}) };
}
