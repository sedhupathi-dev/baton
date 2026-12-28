import type { Run, RunStatus } from "@baton/shared";

const LABEL: Record<RunStatus, string> = {
  queued: "queued",
  running: "running",
  resting: "resting",
  needs_takeover: "needs takeover",
  parked: "parked",
  done: "done",
  failed: "failed",
  stopped: "stopped",
};
const TONE: Record<RunStatus, string> = {
  queued: "",
  running: "open",
  resting: "",
  needs_takeover: "warn",
  parked: "",
  done: "ok",
  failed: "bad",
  stopped: "",
};

export function RunStatusPill({ status }: { status: RunStatus }) {
  return <span className={`pill ${TONE[status]}`}>{LABEL[status]}</span>;
}

/** "details · item 2 of 5" */
export function runPosition(r: Pick<Run, "step" | "item">): string {
  const item = r.item ? `item ${Math.min(r.item.index + 1, r.item.total)} of ${r.item.total}` : "";
  return [r.step, item].filter(Boolean).join(" · ") || "—";
}
