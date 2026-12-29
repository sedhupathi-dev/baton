import { SCOPED_KEYS, ScopedOverrides } from "@baton/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { api, keys } from "../api.ts";
import { BackButton } from "../components/BackButton.tsx";
import { ErrorBox } from "../components/ErrorBox.tsx";
import { Icon } from "../components/Icon.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { SecretsSection } from "../components/SecretsSection.tsx";
import { SettingsEditor } from "../components/SettingsEditor.tsx";
import { TableSkeleton } from "../components/Skeleton.tsx";
import { useCan } from "../roles.ts";

export function GroupPage({ name }: { name: string }) {
  const queries = useQueryClient();
  const navigate = useNavigate();
  const group = useQuery({ queryKey: keys.group(name), queryFn: () => api.call("groups.get", { params: { name } }) });
  const profiles = useQuery({ queryKey: keys.profiles, queryFn: () => api.call("profiles.list") });
  const can = useCan();
  const global = useQuery({ queryKey: keys.settings, queryFn: () => api.call("settings.get"), enabled: can("settings.get") });

  const refresh = async () => {
    await queries.invalidateQueries({ queryKey: keys.groups });
    await queries.invalidateQueries({ queryKey: keys.group(name) });
    await queries.invalidateQueries({ queryKey: keys.profiles });
  };
  const patch = useMutation({
    mutationFn: (body: { set?: ScopedOverrides; unset?: (typeof SCOPED_KEYS)[number][] }) =>
      api.call("groups.patch", { params: { name }, body }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: () => api.call("groups.delete", { params: { name } }),
    onSuccess: async () => {
      await refresh();
      await navigate({ to: "/profiles" });
    },
  });

  const g = group.data;
  const eff = global.data?.effective;
  const members = (profiles.data ?? []).filter((p) => p.group === name);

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
        title={`Group ${name}`}
        subtitle={g ? `${g.profiles} ${g.profiles === 1 ? "profile" : "profiles"} in this group.` : undefined}
        actions={
          <button
            type="button"
            className="btn ghost danger"
            disabled={!g || g.profiles > 0 || remove.isPending}
            title={g && g.profiles > 0 ? "Move or delete its profiles first" : undefined}
            onClick={() => remove.mutate()}
          >
            {remove.isPending ? "Deleting…" : "Delete group"}
          </button>
        }
      />

      <ErrorBox error={group.error ?? patch.error ?? remove.error} />

      {(group.isLoading || global.isLoading) && !g && <TableSkeleton rows={4} label="Loading group" />}

      {g && (
        <section className="card" aria-label="Group profiles">
          <div className="card-head">
            <h3>Profiles in {name}</h3>
            <Link className="small muted" to="/profiles">
              All profiles
            </Link>
          </div>
          {members.length === 0 ? (
            <span className="muted small">No profiles belong to this group yet.</span>
          ) : (
            <div className="member-chips">
              {members.map((p) => (
                <Link key={p.name} className="profile-chip" to="/profiles/$name" params={{ name: p.name }}>
                  <span className={`status-dot${p.browser ? (p.browser.overLimit ? " warn" : " open") : ""}`} aria-hidden="true" />
                  <span>{p.name}</span>
                </Link>
              ))}
            </div>
          )}
        </section>
      )}

      {g && (eff || !can("settings.get")) && (
        <section className="section" aria-labelledby="group-settings">
          <div className="section-head">
            <h2 id="group-settings">Settings</h2>
            <span className="muted small">Overrides apply to all profiles in {name} unless a profile sets its own.</span>
          </div>
          <SettingsEditor
            schema={ScopedOverrides}
            rows={SCOPED_KEYS.map((key) => {
              const own = g.settings[key];
              // These have no global value.
              const groupOnly = key === "proxy" || key === "proxySecret" || key === "proxyBypass" || key === "about";
              return {
                key,
                value: own !== undefined ? own : groupOnly ? undefined : eff?.[key],
                // The global settings are an admin's to see, so what's inherited from them isn't known here.
                unknown: !groupOnly && own === undefined && !eff,
                source: own !== undefined ? "group" : groupOnly ? "default" : "global",
                setHere: own !== undefined,
                // This list adds up over the levels, so only the group's own part is edited here.
                ...(key === "redactSelectors" ? { value: g.settings.redactSelectors ?? [], inherited: eff?.redactSelectors } : {}),
              };
            })}
            onSet={(set, unset) => patch.mutateAsync({ set, ...(unset ? { unset } : {}) })}
            onUnset={(key) => patch.mutateAsync({ unset: SCOPED_KEYS.filter((k) => k === key) })}
          />
        </section>
      )}

      {g && <SecretsSection scope="group" name={name} />}
    </div>
  );
}
