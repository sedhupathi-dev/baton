import { type Client, type ClientOptions, createClient, type RunDetail } from "@baton/shared";
import { localSocketPath } from "@baton/shared/cli-config";
import { localClient as socketClient } from "@baton/shared/socket";
import type { AutomationRef, InputOf, ResultOf } from "./automation.ts";
import type { Duration } from "./duration.ts";

export { type Client, type ClientOptions, createClient };

/**
 * A client for the baton server on this machine, through its local socket (no token: only its owner can open
 * it). The socket is in `BATON_HOME` (default `~/.baton`); pass another path to choose.
 */
export function localClient(socketPath: string = localSocketPath()): Client {
  return socketClient(socketPath);
}

/** A finished run (done, needs takeover, failed or stopped), with the result typed by its automation. */
export type FinishedRun<R> = Omit<RunDetail, "result"> & { result: R | null };

export type StartedRun<R> = RunDetail & {
  /** Polls until the run has finished; resolves on any ending, not only `done`. */
  finished: (options?: { poll?: Duration; signal?: AbortSignal }) => Promise<FinishedRun<R>>;
};

const DEFAULT_POLL_MS = 2000;

/**
 * Queues a run of `automation` on `profile`, with the input typed by the automation's schema. The automation
 * must be registered with the server under the same name. The result type comes from your automation's
 * `result`; the server stores it as JSON and doesn't check it.
 */
export async function startRun<A extends AutomationRef>(
  client: Client,
  automation: A,
  profile: string,
  input: InputOf<A>,
): Promise<StartedRun<ResultOf<A>>> {
  const run = await client.call("runs.start", { body: { automation: automation.name, profile, input } });
  return { ...run, finished: (options) => waitForRun<ResultOf<A>>(client, run.id, options) };
}

export async function waitForRun<R = unknown>(
  client: Client,
  id: string,
  { poll, signal }: { poll?: Duration; signal?: AbortSignal } = {},
): Promise<FinishedRun<R>> {
  for (;;) {
    signal?.throwIfAborted();
    const run = await client.call("runs.get", { params: { id } });
    if (!(run.status === "queued" || run.status === "running")) return run as FinishedRun<R>;
    await new Promise((r) => setTimeout(r, poll ?? DEFAULT_POLL_MS));
  }
}
