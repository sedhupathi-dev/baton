import type { LiveControl, TakeWhen } from "@baton/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useState } from "react";
import { readClaim, writeClaim } from "../../claims.ts";
import { LiveAccessContext } from "../access.ts";

/** What was done with the run from here, to be said until control comes back. */
export type Done = { run: string; text: string };

const DONE = {
  resume: "Resumed. The script is running.",
  finish: "Finished. The run is done.",
  release: "Released. Waiting for someone else.",
  park: "Parked. The tab is closed.",
};

/**
 * What the run page and the control bar can do with the run of the tab shown, for the phone's bars: take control,
 * cancel that, keep it, and resume, release or park.
 */
export function useRunActions({
  control,
  claim: given,
  enabled,
  onClaimed,
}: {
  control: LiveControl | null;
  /** The claim of the page this view is part of, where it holds one itself. */
  claim: string | undefined;
  enabled: boolean;
  onClaimed: () => void;
}) {
  const { api, keeps } = useContext(LiveAccessContext);
  const queries = useQueryClient();
  const run = control?.run ?? null;
  const claimOf = (id: string) => given ?? readClaim(id) ?? "";
  const detail = useQuery({
    queryKey: ["live-run", run],
    queryFn: () => api.call("runs.get", { params: { id: run ?? "" } }),
    enabled: enabled && run !== null,
    refetchInterval: 2000,
  });
  const automation = detail.data?.automation;
  const steps = useQuery({
    queryKey: ["live-automation", automation],
    queryFn: () => api.call("automations.get", { params: { name: automation ?? "" } }),
    enabled: enabled && keeps && automation !== undefined,
  });
  const [done, setDone] = useState<Done | null>(null);
  const refresh = () => void queries.invalidateQueries();
  const finished = (id: string, text: string) => {
    writeClaim(id, null);
    setDone({ run: id, text });
    refresh();
  };

  const take = useMutation({
    mutationFn: (when: TakeWhen) => api.call("runs.claim", { params: { id: run ?? "" }, body: { as: "web", when } }),
    onSuccess: ({ claimId, run: taken }) => {
      writeClaim(taken.id, claimId);
      setDone(null);
      onClaimed();
      refresh();
    },
  });
  const resume = useMutation({
    mutationFn: ({ id, from }: { id: string; from?: string | undefined; atEnd: boolean }) =>
      api.call("runs.resume", { params: { id }, body: { claim: claimOf(id), ...(from ? { from } : {}) } }),
    onSuccess: (_r, { id, atEnd }) => finished(id, atEnd ? DONE.finish : DONE.resume),
  });
  const release = useMutation({
    mutationFn: ({ id }: { id: string; cancel?: boolean }) => api.call("runs.release", { params: { id }, body: { claim: claimOf(id) } }),
    onSuccess: (_r, { id, cancel }) => {
      if (!cancel) return finished(id, DONE.release);
      writeClaim(id, null);
      refresh();
    },
  });
  const park = useMutation({
    mutationFn: (id: string) => api.call("runs.park", { params: { id }, body: { claim: claimOf(id) } }),
    onSuccess: (_r, id) => finished(id, DONE.park),
  });
  const keep = useMutation({ mutationFn: (id: string) => api.call("runs.keep", { params: { id }, body: { claim: claimOf(id) } }) });

  const d = detail.data?.id === run ? detail.data : undefined;
  /** This browser tab asked for control, and the script hasn't got there yet. */
  const request = !control?.you && d?.status === "running" && d.controlRequest && run && readClaim(run) ? d.controlRequest : null;
  const pending = resume.isPending
    ? resume.variables?.atEnd
      ? "Finishing…"
      : "Resuming…"
    : release.isPending
      ? "Releasing…"
      : park.isPending
        ? "Parking…"
        : null;
  const error = take.error ?? resume.error ?? release.error ?? park.error ?? keep.error ?? null;
  return {
    run,
    atEnd: d?.atEnd === true,
    steps: steps.data?.info?.steps ?? [],
    request,
    pending,
    done,
    error,
    keeps,
    take,
    resume,
    release,
    park,
    keep,
  };
}

export type RunActions = ReturnType<typeof useRunActions>;
