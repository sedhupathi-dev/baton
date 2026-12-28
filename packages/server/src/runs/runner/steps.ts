import { stripVTControlCharacters } from "node:util";
import {
  type Automation,
  type Duration,
  isRest,
  minutes,
  type Next,
  type Once,
  type Rest,
  type SolvedCheck,
  type Step,
  type StepContext,
  type StepOptions,
  seconds,
} from "@baton/sdk";
import type { LogLevel, TakeWhen } from "@baton/shared";

/** Where a run goes on from: the step to run next, for which item, and how often that item started over. */
export type Position = { step: string; itemIndex: number; restarts: number };

/** How the step machine ended. `error` is the thrown error, for failure capture. */
export type Ending =
  | { status: "done"; result: unknown; state: unknown }
  | {
      status: "needs_takeover";
      reason: string;
      error: Error | null;
      step: string | null;
      state: unknown;
      until: SolvedCheck | null;
      /** After the last item (nothing went wrong): resuming finishes the run. */
      atEnd?: boolean;
    }
  | { status: "failed"; reason: string; error: Error | null }
  | { status: "stopped" }
  | { status: "resting"; restMs: number; state: unknown };

/**
 * Someone asked to take control of the running run: now (cut the step off), after this step, after this item, or at
 * the end. At the last boundary every kind means the end.
 */
export type ControlRequest = { when: TakeWhen; by: string };

/** What the machine needs from its surroundings: the browser bits of a step's context, and reporting. */
export type StepMachineDeps = {
  automation: Automation;
  input: unknown;
  /** The state saved at the last checkpoint; null for a new run. */
  savedState: unknown;
  position: Position | null;
  /** The step that was running when the run's last process ended mid-step. */
  unfinishedStep: string | null;
  /** The parts of a step's context that come from the browser and the run (page, log, screenshot, …). */
  browserContext: (where: {
    step: string;
    itemIndex: number;
  }) => Pick<
    StepContext<unknown, unknown, unknown>,
    "page" | "context" | "run" | "screenshot" | "wait" | "log" | "type" | "pause" | "pace" | "secret"
  >;
  report: {
    /** Before a step runs. */
    started: (step: string, itemIndex: number, itemsTotal: number | null) => Promise<void>;
    /** After a step: where to go on from, and the state to keep. */
    checkpoint: (position: Position, state: unknown) => Promise<void>;
    log: (level: LogLevel, message: string, where: { step: string | null; itemIndex: number | null }) => void;
  };
  signal: AbortSignal;
  /** Taking control from the script: the pending request, and a signal aborted when it's "now". */
  control?: { pending: () => ControlRequest | null; now: AbortSignal };
  /** Rejects with a `Handover` when a screen asks for a takeover; raced with every step. */
  interrupted?: Promise<never>;
  /** Waiting out a dropped connection (none: a dropped connection is an ordinary failure). */
  network?: NetworkDeps;
  /** When the steps would finish, hand over instead, on the last page (only if this process ran a step). */
  handoverAtEnd?: boolean;
};

export type NetworkDeps = {
  /** The error is a dropped connection (for a timeout, this checks the connection). */
  dropped: (error: Error) => Promise<boolean>;
  /** Waits until the connection works again; false when it didn't come back within `upTo`. */
  waitForConnection: (upTo: Duration) => Promise<boolean>;
  /** What the run waits on, shown with the run ("offline since …"); null when it's working again. */
  status: (text: string | null) => void;
};

/** A takeover the automation asked for: `ctx.handover(…)`, or a screen. */
export class Handover extends Error {
  readonly until: SolvedCheck | null;
  constructor(reason: string, until: SolvedCheck | null = null) {
    super(reason);
    this.until = until;
  }
}
class RestartItem extends Error {}

const DEFAULT_RESTART_LIMIT = 1;
/** After a dropped connection: the waits before each new try, and how long to wait for the connection each time. */
export const NETWORK_DEFAULTS = { retryAfter: [seconds(30), minutes(2), minutes(5)], offlineUpTo: minutes(30) } as const;

const clockTime = (at: number) => new Date(at).toTimeString().slice(0, 5);
const span = (d: number) => (d < 60_000 ? `${Math.round(d / 1000)} s` : `${Math.round(d / 60_000)} min`);

/** Errors as plain text: Playwright colours its messages for terminals, which reads as noise anywhere else. */
function asError(e: unknown): Error {
  const error = e instanceof Error ? e : new Error(String(e));
  error.message = stripVTControlCharacters(error.message);
  if (error.stack) error.stack = stripVTControlCharacters(error.stack);
  return error;
}
const optionsOf = (step: Step<unknown, string>): StepOptions<unknown, string> => (typeof step === "function" ? { run: step } : step);

/** Waits `ms`, ending early (rejecting) when `signal` aborts. */
export function abortableWait(ms: Duration | number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Runs an automation's steps from a position to the end: validates input and state, follows the step each one
 * returns, checkpoints after every step, starts items over when asked, and decides how the run ends. Knows
 * nothing about processes or browsers; `deps` brings those.
 */
export async function runSteps(deps: StepMachineDeps): Promise<Ending> {
  const { automation, report, signal } = deps;
  const steps = automation.steps as Record<string, Step<unknown, string>>;

  const input = automation.input.safeParse(deps.input);
  if (!input.success) return { status: "failed", reason: `invalid input: ${describeIssues(input.error)}`, error: null };

  let items: readonly unknown[];
  try {
    items = automation.items ? automation.items(input.data) : [undefined];
  } catch (e) {
    return { status: "failed", reason: `items() failed: ${asError(e).message}`, error: asError(e) };
  }
  const itemsTotal = automation.items ? items.length : null;

  const stateSchema = automation.state;
  const parseState = (value: unknown) => (stateSchema ? stateSchema.safeParse(value) : { success: true as const, data: value ?? {} });
  const initial = parseState(deps.savedState ?? {});
  if (!initial.success)
    return { status: "failed", reason: `saved state doesn't match the state schema: ${describeIssues(initial.error)}`, error: null };
  let state: unknown = initial.data;

  const limit = automation.restartLimit ?? DEFAULT_RESTART_LIMIT;
  let pos: Position = deps.position ?? { step: automation.start, itemIndex: 0, restarts: 0 };
  // A stop ends the wait for the current step at once; the step's own promise is left behind with its process.
  const stopped = new Promise<never>((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  stopped.catch(() => {});
  // Taking control "now" also ends the wait for the current step at once.
  const takenNow = new Promise<never>((_, reject) => {
    const now = deps.control?.now;
    if (!now) return;
    if (now.aborted) reject(now.reason);
    now.addEventListener("abort", () => reject(now.reason), { once: true });
  });
  takenNow.catch(() => {});
  const interrupted = deps.interrupted ?? new Promise<never>(() => {});
  interrupted.catch(() => {});
  const orStop = <T>(work: Promise<T>) => {
    work.catch(() => {});
    return Promise.race([work, stopped, takenNow, interrupted]);
  };
  const net = automation.network === false ? null : { ...NETWORK_DEFAULTS, ...automation.network };
  /** Tries of the current step after a dropped connection; back to 0 once a step finishes. */
  let netTries = 0;
  const handedTo = () => deps.control?.pending()?.by ?? "someone";

  let resumingUnfinished = deps.unfinishedStep !== null && deps.unfinishedStep === pos.step;
  /** What happened inside the unfinished step, in words for the takeover. */
  let cutOffBy = "the run was cut off";
  const takeover = (
    reason: string,
    error: Error | null,
    step: string | null,
    until: SolvedCheck | null = null,
  ): Extract<Ending, { status: "needs_takeover" }> => ({
    status: "needs_takeover",
    reason,
    error,
    step,
    state,
    until,
  });
  /** A stop or a takeover "now" that came while baton was waiting (for the connection, say). */
  const cutOff = (doing: string): Ending | null => {
    if (signal.aborted) return { status: "stopped" };
    if (deps.control?.now.aborted) return takeover(`taken over by ${handedTo()} ${doing}`, null, pos.step);
    return null;
  };

  /** A step finished in this process (a resumed hold at the end runs none, and finishes). */
  let ranStep = false;
  while (pos.itemIndex < items.length) {
    if (signal.aborted) return { status: "stopped" };
    const stepName = pos.step;
    const def = steps[stepName];
    if (!def) return takeover(`there is no step "${stepName}" (the automation file changed?)`, null, stepName);
    const options = optionsOf(def);
    const where = { step: stepName, itemIndex: pos.itemIndex };

    const ctx: StepContext<unknown, unknown, unknown> = {
      ...deps.browserContext(where),
      input: input.data,
      state,
      item: items[pos.itemIndex],
      itemIndex: pos.itemIndex,
      step: stepName,
      rest: (duration, then) => ({ kind: "rest", ms: duration, next: then }),
      handover: async (reason, options) => {
        throw new Handover(reason, options?.until ?? null);
      },
      restartItem: (reason) => {
        throw new RestartItem(reason);
      },
      signal,
    };

    let next: Next<string> | null = null;
    let rest: Rest<string> | null = null;
    try {
      if (resumingUnfinished && options.once) {
        next = await orStop(afterInterruption(options.once, ctx));
        if (next === null) report.log("info", `${stepName} hadn't happened; running it again`, where);
        else report.log("info", `${stepName} had already happened; going on with ${next}`, where);
      }
      resumingUnfinished = false;
      if (next === null) {
        await report.started(stepName, pos.itemIndex, itemsTotal);
        const returned = await orStop(options.run(ctx));
        if (isRest(returned)) {
          rest = returned;
          next = returned.next;
        } else next = returned;
      }
    } catch (e) {
      if (signal.aborted) return { status: "stopped" };
      if (deps.control?.now.aborted) return takeover(`taken over by ${handedTo()} during ${stepName}`, null, stepName);
      if (e instanceof Handover) return takeover(e.message, null, stepName, e.until);
      const error = asError(e);
      if (!(e instanceof RestartItem) && net && options.network !== false && deps.network && (await deps.network.dropped(error))) {
        const tries = net.retryAfter.length;
        if (netTries >= tries) {
          deps.network.status(null);
          return takeover(`${stepName} failed: ${error.message} (the connection dropped ${netTries + 1} times)`, error, stepName);
        }
        const waitMs = net.retryAfter[netTries] ?? 0;
        netTries++;
        const firstLine = error.message.split("\n")[0] ?? "";
        report.log(
          "warn",
          `the connection dropped (${firstLine}); trying ${stepName} again in ${span(waitMs)} (${netTries} of ${tries})`,
          where,
        );
        deps.network.status(
          `connection dropped at ${clockTime(Date.now())} · try ${netTries} of ${tries} at ${clockTime(Date.now() + waitMs)}`,
        );
        let back: boolean;
        try {
          await orStop(abortableWait(waitMs, signal));
          back = await orStop(deps.network.waitForConnection(net.offlineUpTo));
        } catch (waitError) {
          deps.network.status(null);
          const ended = cutOff("while waiting for the connection");
          if (ended) return ended;
          if (waitError instanceof Handover) return takeover(waitError.message, null, stepName, waitError.until);
          throw waitError;
        }
        deps.network.status(null);
        if (!back)
          return takeover(
            `${stepName} failed: ${firstLine} (the connection didn't come back within ${span(net.offlineUpTo)})`,
            error,
            stepName,
          );
        report.log("info", `the connection works; running ${stepName} again`, where);
        // A step that must not run twice asks its outcome first, as after any cut-off.
        if (options.once) {
          resumingUnfinished = true;
          cutOffBy = "the connection dropped";
        }
        continue;
      }
      const restart = e instanceof RestartItem || (options.restartOn?.test(error.message) ?? false);
      if (!restart) return takeover(`${stepName} failed: ${error.message}`, error, stepName);
      if (pos.restarts >= limit) {
        return takeover(`${stepName} asked to start the item over again (limit ${limit}): ${error.message}`, error, stepName);
      }
      report.log("warn", `starting this item over: ${error.message}`, where);
      pos = { step: automation.start, itemIndex: pos.itemIndex, restarts: pos.restarts + 1 };
      await report.checkpoint(pos, state);
      continue;
    }

    const checked = parseState(ctx.state);
    if (!checked.success)
      return takeover(`after ${stepName}, the state doesn't match the state schema: ${describeIssues(checked.error)}`, null, stepName);
    state = checked.data;
    if (next !== "done" && !(typeof next === "string" && Object.hasOwn(steps, next))) {
      return takeover(`${stepName} returned ${JSON.stringify(next)}, which is not a step`, null, stepName);
    }
    pos = next === "done" ? { step: automation.start, itemIndex: pos.itemIndex + 1, restarts: 0 } : { ...pos, step: next };
    netTries = 0;
    await report.checkpoint(pos, state);
    ranStep = true;

    // Someone asked for control at this boundary: stop here, with nothing cut off.
    const request = deps.control?.pending();
    const more = pos.itemIndex < items.length;
    if (more && request?.when === "step") return takeover(`handed to ${request.by} after ${stepName}`, null, null);
    if (more && request?.when === "item" && next === "done")
      return takeover(`handed to ${request.by} after item ${pos.itemIndex}`, null, null);
    // A break: the position is saved, the process ends, and the run goes on there later. (After the last item
    // there's nothing left to rest for: the run is done.)
    if (rest && more) return { status: "resting", restMs: rest.ms, state };
  }

  // The end. Someone asked for control (any kind means the end now), or the run was started to hand over here: it
  // waits on its last page instead of finishing.
  const request = deps.control?.pending();
  if (ranStep && (request || deps.handoverAtEnd)) {
    const reason = request ? `all done; handed to ${request.by} at the end` : "all done; waiting for a look before it finishes";
    return { ...takeover(reason, null, null), atEnd: true };
  }
  try {
    return { status: "done", result: automation.result ? automation.result(state, input.data) : null, state };
  } catch (e) {
    return takeover(`result() failed: ${asError(e).message}`, asError(e), null);
  }

  /** A `once` step the last process was inside: ask the automation whether it happened, or stop for a person. */
  async function afterInterruption(once: Once<unknown, string>, ctx: StepContext<unknown, unknown, unknown>) {
    if (once === true) {
      throw new Handover(`${cutOffBy} inside ${ctx.step}, which must not run twice: check the page, then resume at the right step`);
    }
    return once.outcome(ctx);
  }
}

function describeIssues(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }): string {
  return error.issues.map((i) => `${i.path.map(String).join(".") || "value"}: ${i.message}`).join("; ");
}
