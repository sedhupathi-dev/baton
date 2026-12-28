import { ApiError } from "@baton/shared";
import type { RunRecord, StoredController } from "../store/repos/index.ts";
import type { Position } from "./runner/steps.ts";

/** How a caller came in, as far as control is concerned. */
export type Via = StoredController["via"];

/** A person in the web UI keeps control while their page pings; agents and the CLI while they send commands. */
export const WEB_LEASE_MS = 2 * 60_000;

export const leaseFor = (via: Via, claimIdleMin: number) => (via === "web" ? WEB_LEASE_MS : claimIdleMin * 60_000);

export const isExpired = (c: StoredController, now: Date) => Date.parse(c.lastActiveAt) + c.leaseMs <= now.getTime();

/** The run's controller, unless their claim has run out. */
export const activeController = (run: RunRecord, now: Date): StoredController | null =>
  run.controller && !isExpired(run.controller, now) ? run.controller : null;

const describe = (c: StoredController) => `${c.name} (${c.via === "web" ? "web UI" : c.via === "cli" ? "CLI" : "remote"})`;

/**
 * Whether someone may take control of `run` now. Throws the reason they can't. `linkId`: a takeover link's session,
 * which may replace the claim made with that same link (another tab of the same browser).
 */
export function checkClaim(run: RunRecord, now: Date, linkId?: string): void {
  if (run.status !== "needs_takeover") throw new ApiError("conflict", `run ${run.id} isn't waiting for a takeover (it's ${run.status})`);
  const holder = activeController(run, now);
  if (holder && !(linkId !== undefined && holder.linkId === linkId))
    throw new ApiError("conflict", `run ${run.id} is controlled by ${describe(holder)}; ask them to release it`);
}

/**
 * Checks that a command on `run` comes from whoever holds it. A run nobody holds can be acted on directly
 * (resume, park), which counts as taking and giving back control in one go.
 */
export function checkControl(run: RunRecord, claim: string | undefined, now: Date): void {
  const holder = activeController(run, now);
  if (holder) {
    if (claim === undefined)
      throw new ApiError("conflict", `run ${run.id} is controlled by ${describe(holder)}; pass their claim, or ask them to release it`);
    if (claim !== holder.claimId) throw new ApiError("conflict", `run ${run.id} is controlled by ${describe(holder)}, not by this claim`);
    return;
  }
  if (claim !== undefined)
    throw new ApiError("conflict", `this claim on run ${run.id} has ended (released, or unused for too long); claim it again`);
}

/**
 * Where a resumed run goes on. Without a choice: at the step that didn't finish, which the automation then treats
 * as cut off (a `once` step's outcome is asked). With `from`/`item`: exactly there, nothing asked. A run held at
 * the end goes on past its last item (it finishes), unless `item` runs one again.
 */
export function resumePosition(
  run: RunRecord,
  choice: { from?: string | undefined; item?: number | undefined },
  steps: { start: string; names: readonly string[] },
): { position: Position; unfinishedStep: string | null } {
  if (run.atEnd && choice.from !== undefined && choice.item === undefined) {
    throw new ApiError(
      "invalid",
      `run ${run.id} has done all its items: resume to finish it, or give --item to run one again (with --from to start it at a step)`,
    );
  }
  if (choice.from !== undefined && !steps.names.includes(choice.from)) {
    throw new ApiError("invalid", `"${choice.from}" is not a step of ${run.automation} (steps: ${steps.names.join(", ")})`);
  }
  const at = run.position ?? { step: steps.start, itemIndex: 0, restarts: 0 };
  if (choice.item !== undefined && run.itemsTotal !== null && choice.item >= run.itemsTotal) {
    throw new ApiError("invalid", `item ${choice.item} doesn't exist: the run has ${run.itemsTotal} (0 to ${run.itemsTotal - 1})`);
  }
  const otherItem = choice.item !== undefined && choice.item !== at.itemIndex;
  if (choice.from === undefined && !otherItem) {
    const unfinished = run.currentStep;
    return { position: { ...at, step: unfinished ?? at.step }, unfinishedStep: unfinished };
  }
  return {
    position: { step: choice.from ?? steps.start, itemIndex: choice.item ?? at.itemIndex, restarts: otherItem ? 0 : at.restarts },
    unfinishedStep: null,
  };
}
