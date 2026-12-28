import type { RunDetail, TakeWhen } from "@baton/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { api, keys } from "../api.ts";
import { readClaim, writeClaim } from "../claims.ts";
import { time } from "../format.ts";
import { useIsOperator } from "../roles.ts";
import { CopyLink } from "./CopyLink.tsx";
import { ErrorBox } from "./ErrorBox.tsx";

const TOUCH_EVERY_MS = 30_000;

/** This browser tab's claim on a run (see claims.ts). */
function useClaim(runId: string) {
  const [claim, setClaimState] = useState<string | null>(() => readClaim(runId));
  const setClaim = useCallback(
    (value: string | null) => {
      writeClaim(runId, value);
      setClaimState(value);
    },
    [runId],
  );
  return [claim, setClaim] as const;
}

/** Take control of a waiting run, then resume it at a step, release it, or park it. Parked runs can be resumed. */
export function TakeoverPanel({
  run,
  extra,
  onTaken,
}: {
  run: RunDetail;
  extra?: ReactNode;
  /** Called once this page holds control of a waiting run (e.g. to open its browser). */
  onTaken?: () => void;
}) {
  const queries = useQueryClient();
  const operator = useIsOperator();
  const [claim, setClaim] = useClaim(run.id);
  const automation = useQuery({
    queryKey: [...keys.automations, run.automation],
    queryFn: () => api.call("automations.get", { params: { name: run.automation } }),
  });
  const steps = automation.data?.info?.steps ?? [];
  const [from, setFrom] = useState("");
  // The run as the server last returned it from an action here, and the `run` prop it was newer than. Until the prop
  // catches up (the cache update reaches the page a moment later), checks below use the returned run, so a claim
  // just taken isn't mistaken for one that ended elsewhere.
  const returned = useRef<{ prop: RunDetail; run: RunDetail } | null>(null);
  const latest = returned.current && returned.current.prop === run ? returned.current.run : run;
  const show = (r: RunDetail) => {
    returned.current = { prop: run, run: r };
    queries.setQueryData(keys.run(run.id), r);
    void queries.invalidateQueries({ queryKey: keys.runs });
  };
  const mine = run.status === "needs_takeover" && run.controller !== null && claim !== null;
  const someoneElse = run.status === "needs_takeover" && run.controller !== null && claim === null;
  const myRequest = run.status === "running" && run.controlRequest !== null && claim !== null;
  const [when, setWhen] = useState<TakeWhen>("step");
  const [confirmNow, setConfirmNow] = useState(false);

  const take = useMutation({
    mutationFn: (w: TakeWhen = "step") => api.call("runs.claim", { params: { id: run.id }, body: { as: "web", when: w } }),
    onSuccess: ({ claimId, run: r }) => {
      show(r);
      setClaim(claimId);
      if (r.status === "needs_takeover" && r.controller) onTaken?.();
    },
  });
  const done = (r: RunDetail) => {
    setClaim(null);
    show(r);
  };
  const withClaim = claim && mine ? { claim } : {};
  const resume = useMutation({
    mutationFn: () => api.call("runs.resume", { params: { id: run.id }, body: { ...withClaim, ...(from ? { from } : {}) } }),
    onSuccess: done,
  });
  const release = useMutation({
    mutationFn: () => api.call("runs.release", { params: { id: run.id }, body: { claim: claim ?? "" } }),
    onSuccess: done,
  });
  const park = useMutation({ mutationFn: () => api.call("runs.park", { params: { id: run.id }, body: withClaim }), onSuccess: done });

  // A claim that ended elsewhere (expired, released, the run ended) is forgotten here too.
  useEffect(() => {
    const pending = latest.status === "running" && latest.controlRequest !== null;
    const holding = latest.status === "needs_takeover" && latest.controller !== null;
    if (claim && !pending && !holding) setClaim(null);
  });
  // Keep control while this page is open.
  useEffect(() => {
    if (!mine || !claim) return;
    const timer = setInterval(() => {
      void api.call("runs.touch", { params: { id: run.id }, body: { claim } }).catch(() => setClaim(null));
    }, TOUCH_EVERY_MS);
    return () => clearInterval(timer);
  }, [mine, claim, run.id, setClaim]);

  const resumeControls = run.atEnd ? (
    <span className="row">
      <button type="button" className="btn primary" disabled={resume.isPending} onClick={() => resume.mutate()}>
        Finish
      </button>
    </span>
  ) : (
    <span className="row">
      <select aria-label="Resume at" value={from} onChange={(e) => setFrom(e.target.value)}>
        <option value="">{run.unfinishedStep ? `where it stopped (${run.unfinishedStep})` : "where it stopped"}</option>
        {steps.map((s) => (
          <option key={s.name} value={s.name}>
            {s.name}
            {s.once ? " (once)" : ""}
          </option>
        ))}
      </select>
      <button type="button" className="btn primary" disabled={resume.isPending} onClick={() => resume.mutate()}>
        Resume
      </button>
    </span>
  );

  const takeFromScript = () => {
    if (when === "now" && !confirmNow) return setConfirmNow(true);
    setConfirmNow(false);
    take.mutate(when);
  };

  return (
    <section className="takeover" aria-label="Takeover">
      {run.status === "resting" && (
        <div className="row">
          <span>
            Resting until {time(run.notBefore)}; its browser was let go. It goes on at <b>{run.step ?? "its next step"}</b> in a fresh tab.
          </span>
          <button type="button" className="btn" disabled={resume.isPending} onClick={() => resume.mutate()}>
            End the break now
          </button>
        </div>
      )}
      {run.status === "running" && !run.controlRequest && (
        <div className="row">
          <span>The script is in control.</span>
          <select aria-label="Take control" value={when} onChange={(e) => setWhen(e.target.value as TakeWhen)}>
            <option value="step">after this step</option>
            <option value="item">after this item</option>
            <option value="end">at the end (after the last item)</option>
            <option value="now">now (cuts the step off)</option>
          </select>
          <button type="button" className="btn" disabled={take.isPending} onClick={takeFromScript}>
            {confirmNow ? "Cut the step off and take control" : "Take control"}
          </button>
        </div>
      )}
      {myRequest && run.controlRequest && (
        <div className="row">
          <span>
            Control passes to you{" "}
            {run.controlRequest.when === "now"
              ? "now"
              : run.controlRequest.when === "end"
                ? "at the end"
                : `after this ${run.controlRequest.when}`}
            …
          </span>
          <button type="button" className="btn" disabled={release.isPending} onClick={() => release.mutate()}>
            Cancel
          </button>
        </div>
      )}
      {run.status === "running" && run.controlRequest && !myRequest && (
        <span>
          <b>{run.controlRequest.name}</b> asked for control{" "}
          {run.controlRequest.when === "now" ? "now" : `after this ${run.controlRequest.when}`}.
        </span>
      )}
      {run.status === "parked" && (
        <>
          <span>Parked: its tab is closed and the browser let go. Resuming queues it again and goes on in a new tab.</span>
          {resumeControls}
        </>
      )}
      {run.status === "needs_takeover" && !run.controller && (
        <div className="row">
          <button
            type="button"
            className="btn primary"
            disabled={take.isPending}
            onClick={() => take.mutate("step")}
            title={onTaken ? "Take control and open the browser" : undefined}
          >
            {take.isPending ? "Taking control…" : "Take control"}
          </button>
          {extra}
          <button
            type="button"
            className="btn ghost"
            disabled={park.isPending}
            onClick={() => park.mutate()}
            title="Close its tab and free the browser; resume it later"
          >
            Park
          </button>
        </div>
      )}
      {run.status === "needs_takeover" && <CopyLink key={run.id} runId={run.id} />}
      {mine && run.controller && (
        <>
          <span className="small">
            <b>You're in control</b>{" "}
            <span className="muted">
              since {time(run.controller.since)}.{" "}
              {run.atEnd ? "Look around in the browser, then finish." : "Fix it in the browser, then resume."}
            </span>
          </span>
          <div className="row">
            {resumeControls}
            {extra}
          </div>
          <div className="row">
            <button type="button" className="btn ghost" disabled={release.isPending} onClick={() => release.mutate()}>
              Release
            </button>
            <button type="button" className="btn ghost" disabled={park.isPending} onClick={() => park.mutate()}>
              Park
            </button>
          </div>
        </>
      )}
      {someoneElse && run.controller && (
        <div className="stack tight">
          <span className="small">
            <b>{run.controller.name}</b> ({run.controller.via === "web" ? "web UI" : run.controller.via === "cli" ? "CLI" : "remote"}) is in
            control since {time(run.controller.since)}.{operator ? "" : " You're watching."}
          </span>
          {extra && <div className="row">{extra}</div>}
        </div>
      )}
      <ErrorBox error={take.error ?? resume.error ?? release.error ?? park.error} />
    </section>
  );
}
