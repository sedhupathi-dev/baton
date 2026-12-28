import type { Event, User } from "@baton/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, keys } from "../../api.ts";
import { ago, exactTimeWithZone } from "../../format.ts";
import { useMe } from "../../roles.ts";
import { ErrorBox } from "../ErrorBox.tsx";
import { Icon } from "../Icon.tsx";
import { Menu, type MenuItem } from "../Menu.tsx";
import { TableSkeleton } from "../Skeleton.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { useAction } from "../useAction.ts";
import { useNow } from "../When.tsx";
import { LicenceSection } from "./LicenceSection.tsx";
import { ROLES } from "./roles.ts";
import { AddUserDialog, EndUserDialog, NewPasswordDialog, RoleDialog } from "./UserDialogs.tsx";

/** Event subjects hold names cut to this length. */
const EVENT_NAME_LENGTH = 60;

/** When each user last signed in, as far as the event log goes back. Names don't differ by upper and lower case. */
export function lastSignIns(events: readonly Event[]): (name: string) => string | null {
  const keyOf = (name: string) => name.slice(0, EVENT_NAME_LENGTH).toLowerCase();
  const last = new Map<string, string>();
  for (const e of events) {
    if (e.type !== "login.ok" || e.subject === null) continue;
    const key = keyOf(e.subject);
    const known = last.get(key);
    if (!known || known < e.at) last.set(key, e.at);
  }
  return (name) => last.get(keyOf(name)) ?? null;
}

type Dialog = { kind: "add" } | { kind: "role" | "password" | "disable" | "delete"; user: User } | null;

/** Settings → Users, for admins: who can sign in, what they may do, and the team licence. */
export function UsersSection() {
  const queries = useQueryClient();
  const now = useNow(30_000);
  const me = useMe();
  const users = useQuery({ queryKey: keys.users, queryFn: () => api.call("users.list") });
  const licence = useQuery({ queryKey: keys.licence, queryFn: () => api.call("licence.get") });
  const events = useQuery({ queryKey: keys.events, queryFn: () => api.call("events.list", { query: { limit: 1000 } }) });
  const [dialog, setDialog] = useState<Dialog>(null);
  const enable = useAction();

  const refresh = () => {
    for (const queryKey of [keys.users, keys.licence, keys.session, keys.events]) void queries.invalidateQueries({ queryKey });
  };
  const close = () => setDialog(null);
  const list = users.data ?? [];
  const admins = list.filter((u) => u.role === "admin" && !u.disabled).length;
  const signedInLast = lastSignIns(events.data ?? []);
  const licensed = licence.data?.state === "valid" || licence.data?.state === "grace";

  const actionsFor = (user: User, lastAdmin: boolean): MenuItem[] => {
    const password: MenuItem = { label: "New password…", onSelect: () => setDialog({ kind: "password", user }) };
    if (lastAdmin) return [password];
    return [
      { label: "Change role…", onSelect: () => setDialog({ kind: "role", user }) },
      password,
      user.disabled
        ? {
            label: "Enable",
            onSelect: () =>
              void enable.run(() => api.call("users.update", { params: { name: user.name }, body: { disabled: false } })).then(refresh),
          }
        : { label: "Disable…", danger: true, onSelect: () => setDialog({ kind: "disable", user }) },
      { label: "Delete…", danger: true, onSelect: () => setDialog({ kind: "delete", user }) },
    ];
  };

  return (
    <>
      <section className="section" aria-label="Users">
        <div className="section-head">
          <p className="muted small section-desc">Who can sign in to this server, and what they may do.</p>
          <button type="button" className="btn primary" onClick={() => setDialog({ kind: "add" })}>
            + Add user
          </button>
        </div>
        <ErrorBox error={users.error ?? licence.error ?? enable.error} />
        {users.isLoading && <TableSkeleton rows={3} label="Loading users" />}
        {users.data && list.length === 0 && <p className="muted small">No users yet: add an admin to sign in with a name.</p>}
        {list.length > 0 && (
          <div className="table-wrap users-wrap">
            <table className="users-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Role</th>
                  <th>State</th>
                  <th>Last sign-in</th>
                  <th className="col-actions">Actions</th>
                </tr>
              </thead>
              <tbody>
                {list.map((user) => {
                  const lastAdmin = user.role === "admin" && !user.disabled && admins === 1;
                  const last = signedInLast(user.name);
                  return (
                    <tr key={user.name}>
                      <td className="user-name">
                        <span className="row">
                          <b title={user.name}>{user.name}</b>
                          {me.name?.toLowerCase() === user.name.toLowerCase() && <span className="mini-tag">You</span>}
                        </span>
                        {lastAdmin && <span className="muted small">The last admin: make another user an admin first.</span>}
                      </td>
                      <td data-label="Role">{ROLES.find((r) => r.value === user.role)?.label}</td>
                      <td data-label="State">
                        <span className={user.disabled ? "pill" : "pill ok"}>{user.disabled ? "Disabled" : "Enabled"}</span>
                      </td>
                      <td data-label="Last sign-in" className="small">
                        {last ? (
                          <Tooltip label={ago(last, now)}>{exactTimeWithZone(last)}</Tooltip>
                        ) : (
                          <span className="muted">Not known</span>
                        )}
                      </td>
                      <td className="col-actions">
                        <Menu className="icon-btn" label={`Actions for ${user.name}`} items={actionsFor(user, lastAdmin)}>
                          <Icon name="more" size={16} />
                        </Menu>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {licence.data && <LicenceSection status={licence.data} seatsUsed={list.filter((u) => !u.disabled).length} onChanged={refresh} />}

      {dialog?.kind === "add" && <AddUserDialog needsLicence={!licensed} onClose={close} onChanged={refresh} />}
      {dialog?.kind === "role" && <RoleDialog user={dialog.user} onClose={close} onChanged={refresh} />}
      {dialog?.kind === "password" && <NewPasswordDialog user={dialog.user} onClose={close} onChanged={refresh} />}
      {(dialog?.kind === "disable" || dialog?.kind === "delete") && (
        <EndUserDialog user={dialog.user} action={dialog.kind} onClose={close} onChanged={refresh} />
      )}
    </>
  );
}
