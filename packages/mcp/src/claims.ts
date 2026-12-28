import type { Client, RunDetail } from "@baton/shared";

export const RELEASE_TIMEOUT_MS = 3_000;

export type ClaimEntry = {
  claimId: string;
  as: string;
};

/**
 * Tracks active run claims inside the MCP server process so the agent never sees raw claim IDs.
 * On disconnect or shutdown, releases every held run (including any claim whose RPC finishes
 * after closing begins) within a single bounded timeout.
 */
export class ClaimStore {
  private readonly claims = new Map<string, ClaimEntry>();
  private closing = false;
  private closingDeadline = 0;
  private closingClient: (() => Promise<Client>) | null = null;
  private readonly lateReleases = new Set<Promise<void>>();

  get isClosing(): boolean {
    return this.closing;
  }

  /**
   * Records a claim. If shutdown has already begun, immediately releases the claim within the
   * remaining shutdown budget and returns `false`.
   */
  set(runId: string, claimId: string, as = "mcp", client?: Client): boolean {
    if (this.closing) {
      this.releaseLate(runId, claimId, client);
      return false;
    }
    this.claims.set(runId, { claimId, as });
    return true;
  }

  get(runId: string): string | undefined {
    return this.claims.get(runId)?.claimId;
  }

  getEntry(runId: string): ClaimEntry | undefined {
    return this.claims.get(runId);
  }

  delete(runId: string): void {
    this.claims.delete(runId);
  }

  get size(): number {
    return this.claims.size;
  }

  entries(): [string, ClaimEntry][] {
    return [...this.claims.entries()];
  }

  /**
   * Compares a stored claim against the server's view of `run`.
   * Returns `true` only if we genuinely hold control right now; forgets the claim if it has
   * expired, been superseded, or the run has moved on.
   */
  reconcile(run: RunDetail): boolean {
    const entry = this.claims.get(run.id);
    if (!entry) return false;
    if (run.status === "needs_takeover" && run.controller?.name === entry.as) {
      return true;
    }
    if (run.status === "running" && run.controlRequest?.name === entry.as) {
      return false;
    }
    this.claims.delete(run.id);
    return false;
  }

  private releaseLate(runId: string, claimId: string, knownClient?: Client): void {
    const remaining = this.closingDeadline - Date.now();
    if (remaining <= 0) return;

    const work = (async () => {
      try {
        const client = knownClient ?? (this.closingClient ? await this.closingClient() : null);
        if (!client) return;
        await client.call("runs.release", { params: { id: runId }, body: { claim: claimId } });
      } catch {
        // swallow release errors during shutdown
      }
    })();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const bounded = Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, remaining);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
      this.lateReleases.delete(bounded);
    });

    this.lateReleases.add(bounded);
  }

  /**
   * Marks the store as closing and releases all currently held runs in parallel, giving up
   * after `timeoutMs` (default 3 s). Any claim arriving after this starts is released immediately
   * within the same 3 s window.
   */
  async releaseAll(getClient: () => Promise<Client>, timeoutMs = RELEASE_TIMEOUT_MS): Promise<void> {
    this.closing = true;
    this.closingDeadline = Date.now() + timeoutMs;
    this.closingClient = getClient;

    const held = this.entries();
    this.claims.clear();
    if (held.length === 0 && this.lateReleases.size === 0) return;

    let client: Client | null = null;
    if (held.length > 0) {
      try {
        client = await getClient();
      } catch {
        client = null;
      }
    }

    const work = (async () => {
      if (client && held.length > 0) {
        await Promise.allSettled(
          held.map(([id, entry]) => client.call("runs.release", { params: { id }, body: { claim: entry.claimId } })),
        );
      }
      if (this.lateReleases.size > 0) {
        await Promise.allSettled([...this.lateReleases]);
      }
    })();

    const remaining = Math.max(0, this.closingDeadline - Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, remaining);
      timer.unref?.();
    });

    try {
      await Promise.race([work, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
