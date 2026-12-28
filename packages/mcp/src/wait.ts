import type { Client, RunDetail, RunStatus } from "@baton/shared";

export const DEFAULT_WAIT_MS = 50_000;
export const DEFAULT_POLL_MS = 300;

export type WaitOptions = {
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
  pollMs?: number;
};

export type WaitRunResult = {
  run: RunDetail;
  timedOut: boolean;
  cancelled: boolean;
};

export type WaitClaimResult = {
  run: RunDetail;
  acquired: boolean;
  timedOut: boolean;
  cancelled: boolean;
};

/** True when a run has reached a state where waiting should stop immediately. */
export function isWaitSettled(status: RunStatus): boolean {
  return status === "done" || status === "failed" || status === "stopped" || status === "parked" || status === "needs_takeover";
}

/** Sleeps for `ms` milliseconds, resolving early if `signal` aborts. */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Waits for a run until it finishes, fails, stops, parks, or needs a takeover,
 * capped at `timeoutMs` (default 50 s). Cancellation stops waiting without stopping the run.
 */
export async function waitForRun(client: Client, initial: RunDetail, options: WaitOptions = {}): Promise<WaitRunResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const deadline = Date.now() + timeoutMs;
  let run = initial;

  while (!isWaitSettled(run.status)) {
    if (options.signal?.aborted) return { run, timedOut: false, cancelled: true };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { run, timedOut: true, cancelled: false };
    await sleepAbortable(Math.min(pollMs, remaining), options.signal);
    if (options.signal?.aborted) return { run, timedOut: false, cancelled: true };
    run = await client.call("runs.get", { params: { id: run.id } });
  }

  return { run, timedOut: false, cancelled: false };
}

/**
 * Waits for a requested claim to be granted (or for the run to stop waiting for it),
 * capped at `timeoutMs` (default 50 s). Cancellation stops waiting without stopping the run.
 */
export async function waitForClaim(
  client: Client,
  initial: RunDetail,
  asName: string,
  options: WaitOptions = {},
): Promise<WaitClaimResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const deadline = Date.now() + timeoutMs;
  let run = initial;
  // The server names signed-in users itself, so ask it what this claim is called.
  const name = initial.controlRequest?.name ?? initial.controller?.name ?? asName;

  while (run.status === "running" && run.controlRequest?.name === name) {
    if (options.signal?.aborted) return { run, acquired: false, timedOut: false, cancelled: true };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { run, acquired: false, timedOut: true, cancelled: false };
    await sleepAbortable(Math.min(pollMs, remaining), options.signal);
    if (options.signal?.aborted) return { run, acquired: false, timedOut: false, cancelled: true };
    run = await client.call("runs.get", { params: { id: run.id } });
  }

  return {
    run,
    acquired: run.controller?.name === name,
    timedOut: false,
    cancelled: false,
  };
}

/**
 * Waits for a newly-started manual run to leave `queued` so it can be claimed,
 * sharing the same deadline budget with the subsequent claim.
 */
export async function waitWhileQueued(
  client: Client,
  initial: RunDetail,
  deadline: number,
  options: WaitOptions = {},
): Promise<WaitRunResult> {
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  let run = initial;

  while (run.status === "queued") {
    if (options.signal?.aborted) return { run, timedOut: false, cancelled: true };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { run, timedOut: true, cancelled: false };
    await sleepAbortable(Math.min(pollMs, remaining), options.signal);
    if (options.signal?.aborted) return { run, timedOut: false, cancelled: true };
    run = await client.call("runs.get", { params: { id: run.id } });
  }

  return { run, timedOut: false, cancelled: false };
}
