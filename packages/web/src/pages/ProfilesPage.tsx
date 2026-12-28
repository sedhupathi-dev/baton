import { Name } from "@baton/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { api, keys } from "../api.ts";
import { EmptyState } from "../components/EmptyState.tsx";
import { ErrorBox } from "../components/ErrorBox.tsx";
import { Icon } from "../components/Icon.tsx";
import { Modal } from "../components/Modal.tsx";
import { NewGroupDialog } from "../components/NewGroupDialog.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { CardsSkeleton } from "../components/Skeleton.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { useOpenBrowser } from "../components/useOpenBrowser.tsx";
import { useNow } from "../components/When.tsx";
import { ago, exactTimeWithZone } from "../format.ts";

function NewProfileDialog({ groups, onClose }: { groups: string[]; onClose: () => void }) {
  const queries = useQueryClient();
  const [name, setName] = useState("");
  const [group, setGroup] = useState(groups[0] ?? "");
  const create = useMutation({
    mutationFn: () => api.call("profiles.create", { body: { name, group } }),
    onSuccess: async () => {
      await queries.invalidateQueries({ queryKey: keys.profiles });
      await queries.invalidateQueries({ queryKey: keys.groups });
      onClose();
    },
  });
  const valid = Name.safeParse(name).success && group !== "";
  return (
    <Modal title="New profile" onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) create.mutate();
        }}
      >
        <label className="field">
          Name
          <input value={name} onChange={(e) => setName(e.target.value.toLowerCase())} placeholder="acct-a" autoComplete="off" />
        </label>
        <label className="field">
          Group
          <select value={group} onChange={(e) => setGroup(e.target.value)}>
            {groups.map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </select>
        </label>
        <span className="muted small">Lowercase letters, digits and dashes. Inherits settings from its group.</span>
        <ErrorBox error={create.error} />
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={!valid || create.isPending}>
            {create.isPending ? "Creating…" : "Create profile"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function ProfilesPage() {
  const now = useNow(30_000);
  const groups = useQuery({ queryKey: keys.groups, queryFn: () => api.call("groups.list") });
  const profiles = useQuery({ queryKey: keys.profiles, queryFn: () => api.call("profiles.list"), refetchInterval: 10_000 });
  const queries = useQueryClient();
  const [dialog, setDialog] = useState<"group" | "profile" | null>(null);
  const [closing, setClosing] = useState<string | null>(null);
  const opener = useOpenBrowser();
  const close = useMutation({
    mutationFn: (name: string) => {
      setClosing(name);
      return api.call("browser.close", { params: { name } });
    },
    onSettled: async () => {
      setClosing(null);
      await queries.invalidateQueries({ queryKey: keys.profiles });
      await queries.invalidateQueries({ queryKey: keys.status });
    },
  });
  const groupNames = (groups.data ?? []).map((g) => g.name);

  return (
    <div className="page">
      <PageHeader
        title="Profiles"
        subtitle="Isolated browser profiles grouped by shared settings. Logins and cookies stay between runs."
        actions={
          <>
            <button type="button" className="btn" onClick={() => setDialog("group")}>
              <Icon name="folder" size={14} />
              New group
            </button>
            <button type="button" className="btn primary" disabled={groupNames.length === 0} onClick={() => setDialog("profile")}>
              <Icon name="plus" size={14} />
              New profile
            </button>
          </>
        }
      />

      <ErrorBox error={groups.error ?? profiles.error ?? opener.error ?? close.error} />

      {groups.isLoading && !groups.data && <CardsSkeleton count={2} label="Loading profiles" />}

      {groups.data && groups.data.length === 0 && (
        <EmptyState
          icon="profiles"
          title="No groups yet"
          description="A group holds profiles that share settings. Create one above, then add a profile and sign in to a site in its browser."
        />
      )}

      {groups.data && groups.data.length > 0 && (
        <div className="grid2">
          {groups.data.map((g) => {
            const members = (profiles.data ?? []).filter((p) => p.group === g.name);
            const overrideKeys = Object.entries(g.settings);
            return (
              <section key={g.name} className="card" aria-label={`Group ${g.name}`}>
                <div className="group-card-head">
                  <div className="row">
                    <Link className="group-title" to="/groups/$name" params={{ name: g.name }}>
                      <span>{g.name}</span>
                      <span className="count-pill num">{members.length}</span>
                    </Link>
                    {overrideKeys.length > 0 && (
                      <span className="mini-tag" title={overrideKeys.map(([k, v]) => `${k}=${String(v)}`).join(" · ")}>
                        {overrideKeys.length} {overrideKeys.length === 1 ? "override" : "overrides"}
                      </span>
                    )}
                  </div>
                  <Link
                    className="btn small ghost"
                    to="/groups/$name"
                    params={{ name: g.name }}
                    aria-label={`Settings for group ${g.name}`}
                  >
                    <Icon name="sliders" size={13} />
                    Settings
                  </Link>
                </div>

                {members.length === 0 ? (
                  <span className="muted small">No profiles in this group yet.</span>
                ) : (
                  <div className="profile-list">
                    {members.map((p) => (
                      <div key={p.name} className="profile-row">
                        <div className="profile-main">
                          <Link className="profile-name-link" to="/profiles/$name" params={{ name: p.name }}>
                            <span
                              className={`status-dot${p.browser ? (p.browser.overLimit ? " warn" : " open") : ""}`}
                              aria-hidden="true"
                            />
                            <span>{p.name}</span>
                          </Link>
                          <span className="muted small">
                            {p.browser ? (
                              <>
                                browser {p.browser.state} ·{" "}
                                <Tooltip label={`opened ${ago(p.browser.openedAt, now)}`}>{exactTimeWithZone(p.browser.openedAt)}</Tooltip>
                              </>
                            ) : (
                              <>
                                closed · <Tooltip label={`created ${ago(p.createdAt, now)}`}>{exactTimeWithZone(p.createdAt)}</Tooltip>
                              </>
                            )}
                          </span>
                        </div>

                        <span className={`pill ${p.browser ? (p.browser.overLimit ? "warn" : "open") : ""}`}>
                          {p.browser ? (p.browser.overLimit ? "over limit" : "open") : "closed"}
                        </span>

                        <div className="row">
                          {p.browser ? (
                            <>
                              <Link className="btn small" to="/profiles/$name/live" params={{ name: p.name }} search={{}}>
                                <Icon name="browser" size={12} />
                                View
                              </Link>
                              <button
                                type="button"
                                className="btn small ghost"
                                disabled={closing === p.name}
                                onClick={() => close.mutate(p.name)}
                              >
                                {closing === p.name ? "Closing…" : "Close"}
                              </button>
                            </>
                          ) : (
                            <button type="button" className="btn small" disabled={opener.pending} onClick={() => opener.open(p.name)}>
                              Open
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {dialog === "group" && <NewGroupDialog onClose={() => setDialog(null)} />}
      {dialog === "profile" && <NewProfileDialog groups={groupNames} onClose={() => setDialog(null)} />}
      {opener.dialog}
    </div>
  );
}
