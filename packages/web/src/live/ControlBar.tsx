import type { LiveControl, TakeWhen } from "@baton/shared";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useContext, useState } from "react";
import { readClaim, writeClaim } from "../claims.ts";
import { ErrorBox } from "../components/ErrorBox.tsx";
import { LiveAccessContext } from "./access.ts";
import { useSecondsUntil } from "./phone/useSecondsUntil.ts";

/** Who controls the tab shown, and the way to take control: of a run (claim), or of the free tabs. */
export function ControlBar({
  control,
  onTakeFreeTabs,
  onClaimed,
}: {
  control: LiveControl;
  onTakeFreeTabs: () => void;
  onClaimed: () => void;
}) {
  const { api, linked, keeps } = useContext(LiveAccessContext);
  const [when, setWhen] = useState<TakeWhen>("step");
  const [confirmNow, setConfirmNow] = useState(false);
  const claim = useMutation({
    mutationFn: (w: TakeWhen) => api.call("runs.claim", { params: { id: control.run ?? "" }, body: { as: "web", when: w } }),
    onSuccess: ({ claimId, run }) => {
      writeClaim(run.id, claimId);
      onClaimed();
    },
  });
  const run = control.run;
  const claimOf = () => (run ? readClaim(run) : null) ?? "";
  const keep = useMutation({ mutationFn: () => api.call("runs.keep", { params: { id: run ?? "" }, body: { claim: claimOf() } }) });
  const resumeNow = useMutation({
    mutationFn: () => api.call("runs.resume", { params: { id: run ?? "" }, body: { claim: claimOf() } }),
  });
  const secondsLeft = useSecondsUntil(control.resumesAt ?? null);
  const runLink = linked
    ? "the run"
    : run && (
        <Link to="/runs/$id" params={{ id: run }}>
          run {run}
        </Link>
      );

  let tone = "watching";
  let body: React.ReactNode;
  if (control.you && control.resumesAt) {
    tone = "solved";
    body = (
      <>
        <span>
          <b>Solved.</b> {runLink} resumes by itself in {secondsLeft} s.
        </span>
        <span className="row">
          {keeps && (
            <button type="button" className="btn small" disabled={keep.isPending} onClick={() => keep.mutate()}>
              Keep control
            </button>
          )}
          <button type="button" className="btn small primary" disabled={resumeNow.isPending} onClick={() => resumeNow.mutate()}>
            Resume now
          </button>
        </span>
      </>
    );
  } else if (control.you) {
    tone = "you";
    body = (
      <span>
        <b>You're in control</b>
        {run ? (
          <>
            {" "}
            of {runLink}. Resume, release or park it {linked ? "above" : "on the run's page"}.
          </>
        ) : (
          " of this browser's tabs."
        )}
      </span>
    );
  } else if (control.by.kind === "script") {
    body = (
      <>
        <span>
          <b>The script is in control</b> ({runLink}). You're watching.
        </span>
        <span className="row">
          <select aria-label="Take control when" value={when} onChange={(e) => setWhen(e.target.value as TakeWhen)}>
            <option value="step">after this step</option>
            <option value="item">after this item</option>
            <option value="now">now (cuts the step off)</option>
          </select>
          <button
            type="button"
            className="btn small"
            disabled={claim.isPending}
            onClick={() => {
              if (when === "now" && !confirmNow) return setConfirmNow(true);
              setConfirmNow(false);
              claim.mutate(when);
            }}
          >
            {confirmNow ? "Cut the step off and take control" : "Take control"}
          </button>
        </span>
      </>
    );
  } else if (control.by.kind === "nobody") {
    body = (
      <>
        <span>
          <b>{runLink} waits for someone.</b> You're watching.
        </span>
        <button type="button" className="btn small primary" disabled={claim.isPending} onClick={() => claim.mutate("step")}>
          Take control
        </button>
      </>
    );
  } else {
    body = (
      <>
        <span>
          <b>{control.by.name ?? "Someone"}</b> ({control.by.kind}) is in control{run ? <> of {runLink}</> : null}. You're watching.
        </span>
        {!run && (
          <button type="button" className="btn small" onClick={onTakeFreeTabs}>
            Take control
          </button>
        )}
      </>
    );
  }
  return (
    <div className={`control-bar ${tone}`} role="status" aria-label="Who is in control">
      {body}
      <ErrorBox error={claim.error ?? keep.error ?? resumeNow.error} />
    </div>
  );
}
