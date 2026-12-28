import type { TrashItem } from "@baton/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, keys } from "../api.ts";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { ErrorBox } from "../components/ErrorBox.tsx";
import { Icon } from "../components/Icon.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { TableSkeleton } from "../components/Skeleton.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { useNow } from "../components/When.tsx";
import { ago, exactTimeWithZone, localDateTime } from "../format.ts";

export function TrashPage() {
  const queries = useQueryClient();
  const now = useNow(30_000);
  const trash = useQuery({ queryKey: keys.trash, queryFn: () => api.call("trash.list") });
  const [confirmPurge, setConfirmPurge] = useState<TrashItem | null>(null);
  const [confirmEmpty, setConfirmEmpty] = useState(false);
  const [restoring, setRestoring] = useState<string | null>(null);

  const refresh = async () => {
    await queries.invalidateQueries({ queryKey: keys.trash });
    await queries.invalidateQueries({ queryKey: keys.profiles });
    await queries.invalidateQueries({ queryKey: keys.groups });
  };
  const restore = useMutation({
    mutationFn: (id: string) => {
      setRestoring(id);
      return api.call("trash.restore", { params: { id } });
    },
    onSuccess: refresh,
    onSettled: () => setRestoring(null),
  });
  const purge = useMutation({
    mutationFn: (id: string) => api.call("trash.delete", { params: { id } }),
    onSuccess: async () => {
      setConfirmPurge(null);
      await refresh();
    },
  });
  const emptyAll = useMutation({
    mutationFn: () => api.call("trash.empty"),
    onSuccess: async () => {
      setConfirmEmpty(false);
      await refresh();
    },
  });

  const items = trash.data ?? [];

  return (
    <div className="page">
      <PageHeader
        title="Trash"
        subtitle="Deleted profiles, with their logins and cookies, until they're purged."
        actions={
          items.length > 0 ? (
            <button type="button" className="btn ghost danger" onClick={() => setConfirmEmpty(true)}>
              <Icon name="trash" size={14} />
              Empty trash
            </button>
          ) : undefined
        }
      />

      <ErrorBox error={trash.error ?? restore.error ?? purge.error ?? emptyAll.error} />

      {trash.isLoading && !trash.data && <TableSkeleton rows={3} label="Loading trash" />}

      {trash.data && items.length === 0 && (
        <EmptyState
          icon="trash"
          title="The trash is empty."
          description="Deleted profiles are kept here until their retention period passes, so you can restore them if needed."
        />
      )}

      {items.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Profile</th>
                <th>Group</th>
                <th>Deleted</th>
                <th>Purged after</th>
                <th className="col-actions">Actions</th>
              </tr>
            </thead>
            <tbody>
              {items.map((t) => (
                <tr key={t.id}>
                  <td>
                    <b>{t.profile}</b>
                  </td>
                  <td>
                    <span className="mini-tag">{t.group}</span>
                  </td>
                  <td className="small">
                    <Tooltip label={ago(t.deletedAt, now)}>{exactTimeWithZone(t.deletedAt)}</Tooltip>
                  </td>
                  <td className="small muted">
                    <Tooltip label={localDateTime(t.purgeAfter)}>{exactTimeWithZone(t.purgeAfter)}</Tooltip>
                  </td>
                  <td className="col-actions">
                    <div className="row-actions">
                      <button type="button" className="btn small" disabled={restoring === t.id} onClick={() => restore.mutate(t.id)}>
                        {restoring === t.id ? "Restoring…" : "Restore"}
                      </button>
                      <button type="button" className="btn small ghost danger" onClick={() => setConfirmPurge(t)}>
                        Purge now
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {confirmPurge && (
        <ConfirmDialog
          title={`Purge ${confirmPurge.profile}?`}
          message="This permanently removes its browser profile, logins, and cookies. This cannot be undone."
          confirmLabel={purge.isPending ? "Purging…" : "Purge permanently"}
          danger
          busy={purge.isPending}
          onConfirm={() => purge.mutate(confirmPurge.id)}
          onClose={() => setConfirmPurge(null)}
        />
      )}

      {confirmEmpty && (
        <ConfirmDialog
          title="Empty trash?"
          message={`Permanently delete all ${items.length} trashed ${items.length === 1 ? "profile" : "profiles"} and their saved logins. This cannot be undone.`}
          confirmLabel={emptyAll.isPending ? "Emptying…" : "Empty trash"}
          danger
          busy={emptyAll.isPending}
          onConfirm={() => emptyAll.mutate()}
          onClose={() => setConfirmEmpty(false)}
        />
      )}
    </div>
  );
}
