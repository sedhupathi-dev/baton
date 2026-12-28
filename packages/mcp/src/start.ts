import type { Readable, Writable } from "node:stream";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { ClaimStore, RELEASE_TIMEOUT_MS } from "./claims.ts";
import { type BatonMcpOptions, createBatonMcpServer } from "./server.ts";

export type StartMcpStdioOptions = Omit<BatonMcpOptions, "claims"> & {
  stdin?: Readable;
  stdout?: Writable;
  onError?: (message: string) => void;
  /** Optional abort signal (used by tests); SIGINT/SIGTERM are also handled when using process stdio. */
  signal?: AbortSignal | undefined;
  /** Timeout for releasing held claims on shutdown (default 3 s). */
  releaseTimeoutMs?: number;
  /** Expose claim store for testing. */
  claims?: ClaimStore;
};

/**
 * Serves Baton's MCP server over stdio until the client disconnects or a stop signal arrives.
 * Releases any held runs (within 3 s) before resolving. Never writes anything non-protocol to stdout.
 */
export async function startMcpStdio(options: StartMcpStdioOptions): Promise<void> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const claims = options.claims ?? new ClaimStore();
  const releaseTimeoutMs = options.releaseTimeoutMs ?? RELEASE_TIMEOUT_MS;
  const logErr = options.onError ?? ((msg: string) => process.stderr.write(`${msg}\n`));

  const transport = new StdioServerTransport(stdin, stdout);

  let closed = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const handle = serveStdio(
    () =>
      createBatonMcpServer({
        getClient: options.getClient,
        claims,
        only: options.only,
        noTakeover: options.noTakeover,
        as: options.as,
        waitTimeoutMs: options.waitTimeoutMs,
        pollMs: options.pollMs,
      }),
    {
      transport,
      onerror: (err) => logErr(`baton mcp error: ${err.message}`),
    },
  );

  // Chain onto transport.onclose set by serveStdio so we always notice client disconnect.
  const sdkOnClose = transport.onclose;
  transport.onclose = () => {
    sdkOnClose?.();
    void shutdown();
  };

  async function shutdown(): Promise<void> {
    if (closed) return;
    closed = true;
    cleanupListeners();
    try {
      await claims.releaseAll(options.getClient, releaseTimeoutMs);
    } catch (err) {
      logErr(`baton mcp release error: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      await handle.close();
    } catch {
      // ignore close errors on already-closed streams
    }
    resolveDone();
  }

  const onSignal = () => {
    void shutdown();
  };

  const useProcessSignals = !options.stdin && !options.stdout;
  if (useProcessSignals) {
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }
  options.signal?.addEventListener("abort", onSignal, { once: true });

  function cleanupListeners() {
    if (useProcessSignals) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    options.signal?.removeEventListener("abort", onSignal);
  }

  if (options.signal?.aborted) {
    await shutdown();
    return;
  }

  await done;
}
