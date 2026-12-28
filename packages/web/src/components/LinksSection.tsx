import type { LinkSummary } from "@baton/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { api, keys } from "../api.ts";
import { localDateTime } from "../format.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { ErrorBox } from "./ErrorBox.tsx";
import { TableSkeleton } from "./Skeleton.tsx";

/** Takeover links that can still be used or are in use, for admins. */
export function LinksSection() {
  const queries = useQueryClient();
  const links = useQuery({ queryKey: keys.links, queryFn: () => api.call("links.list"), refetchInterval: 10_000 });
  const [revoking, setRevoking] = useState<LinkSummary | null>(null);
  const revoke = useMutation({
    mutationFn: (id: string) => api.call("links.revoke", { params: { id } }),
    onSuccess: async () => {
      await queries.invalidateQueries({ queryKey: keys.links });
      setRevoking(null);
    },
  });
  return (
    <section className="section" aria-label="Takeover links">
      <p className="muted small section-desc">Links that can still be used, or whose session is still running.</p>
      <ErrorBox error={links.error} />
      {links.isLoading && <TableSkeleton rows={3} label="Loading links" />}
      {links.data?.length === 0 && (
        <EmptyState icon="key" title="No open links" description="Make one with Copy link on a run that waits for a takeover." />
      )}
      {links.data && links.data.length > 0 && (
        <ul className="link-list">
          {links.data.map((l) => (
            <li key={l.id} className="panel link-item">
              <div className="link-item-main">
                <Link to="/runs/$id" params={{ id: l.runId }}>
                  <b>{l.automation}</b> on {l.profile}
                </Link>
                <span className="muted small">
                  <span className="mono">{l.id.slice(0, 8)}</span> · made by {l.createdBy} · {localDateTime(l.createdAt)}
                </span>
                <span className="small">
                  {l.state === "open" ? (
                    <>
                      <span className="pill open">Not used</span> until {localDateTime(l.expiresAt)}
                    </>
                  ) : (
                    <>
                      <span className="pill warn">In use</span> {l.usedBy}, until {localDateTime(l.sessionUntil ?? l.expiresAt)}
                    </>
                  )}
                </span>
              </div>
              <button
                type="button"
                className="btn small ghost danger"
                onClick={() => {
                  revoke.reset();
                  setRevoking(l);
                }}
              >
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
      {revoking && (
        <ConfirmDialog
          title="Revoke this link?"
          message={revoking.state === "open" ? "It can't be used any more." : "Its session ends at once."}
          cancelLabel="Keep"
          confirmLabel={revoke.isPending ? "Revoking…" : "Revoke"}
          danger
          busy={revoke.isPending}
          error={revoke.error}
          onConfirm={() => revoke.mutate(revoking.id)}
          onClose={() => setRevoking(null)}
        />
      )}
    </section>
  );
}
