import type { Client, RunDetail, RunStatus } from "@baton/shared";
import { describe, expect, it } from "vitest";
import { ClaimStore } from "./claims.ts";
import { waitForClaim, waitForRun } from "./wait.ts";

function makeRun(status: RunStatus, overrides: Partial<RunDetail> = {}): RunDetail {
  return {
    id: "run-1",
    automation: "demo",
    profile: "acct-a",
    status,
    createdAt: "2026-12-26T00:00:00.000Z",
    startedAt: "2026-12-26T00:00:01.000Z",
    endedAt: null,
    step: "open",
    item: null,
    reason: null,
    error: null,
    priority: 0,
    notBefore: null,
    waitingFor: null,
    pace: "normal",
    controller: null,
    controlRequest: null,
    handoverAtEnd: false,
    atEnd: false,
    input: {},
    state: null,
    result: null,
    unfinishedStep: null,
    solveCheck: null,
    files: [],
    stats: null,
    ...overrides,
  };
}

function fakeClient(handler: (name: string, args: unknown) => Promise<unknown>): Client {
  return {
    call: ((name: string, args?: unknown) => handler(name, args)) as Client["call"],
    fetchFile: async () => ({ data: new Uint8Array(), contentType: "application/octet-stream" }),
  };
}

describe("waitForRun", () => {
  it("returns as soon as the run reaches a settled status", async () => {
    const statuses: RunStatus[] = ["running", "running", "done"];
    let idx = 0;
    const client = fakeClient(async () => makeRun(statuses[Math.min(idx++, statuses.length - 1)] ?? "done"));
    const res = await waitForRun(client, makeRun("queued"), { pollMs: 5, timeoutMs: 1_000 });
    expect(res.run.status).toBe("done");
    expect(res.timedOut).toBe(false);
    expect(res.cancelled).toBe(false);
  });

  it("stops at the time limit when the run is still running", async () => {
    const client = fakeClient(async () => makeRun("running"));
    const res = await waitForRun(client, makeRun("running"), { pollMs: 10, timeoutMs: 35 });
    expect(res.run.status).toBe("running");
    expect(res.timedOut).toBe(true);
    expect(res.cancelled).toBe(false);
  });

  it("stops waiting when cancelled without calling runs.stop", async () => {
    const calls: string[] = [];
    const client = fakeClient(async (name) => {
      calls.push(name);
      return makeRun("running");
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const res = await waitForRun(client, makeRun("running"), { pollMs: 10, timeoutMs: 5_000, signal: ac.signal });
    expect(res.cancelled).toBe(true);
    expect(res.timedOut).toBe(false);
    expect(calls).not.toContain("runs.stop");
  });
});

describe("waitForClaim", () => {
  it("waits until control passes to the agent", async () => {
    let calls = 0;
    const client = fakeClient(async () => {
      calls += 1;
      if (calls < 2) {
        return makeRun("running", {
          controlRequest: { name: "agent-a", via: "cli", when: "step", since: "2026-12-26T00:00:01.000Z" },
        });
      }
      return makeRun("needs_takeover", {
        controller: { name: "agent-a", via: "cli", since: "2026-12-26T00:00:02.000Z", lastActiveAt: "2026-12-26T00:00:02.000Z" },
      });
    });

    const initial = makeRun("running", {
      controlRequest: { name: "agent-a", via: "cli", when: "step", since: "2026-12-26T00:00:01.000Z" },
    });
    const res = await waitForClaim(client, initial, "agent-a", { pollMs: 5, timeoutMs: 1_000 });
    expect(res.acquired).toBe(true);
    expect(res.timedOut).toBe(false);
  });
});

describe("ClaimStore", () => {
  it("releases all held runs in parallel and bounds shutdown time", async () => {
    const released: { id: string; claim: string }[] = [];
    const store = new ClaimStore();
    store.set("r1", "c1", "agent");
    store.set("r2", "c2", "agent");

    const client = fakeClient(async (name, args) => {
      if (name === "runs.release") {
        const a = args as { params: { id: string }; body: { claim: string } };
        released.push({ id: a.params.id, claim: a.body.claim });
      }
      return makeRun("needs_takeover");
    });

    await store.releaseAll(async () => client, 500);
    expect(store.size).toBe(0);
    expect(released.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: "r1", claim: "c1" },
      { id: "r2", claim: "c2" },
    ]);
  });

  it("releases a claim that arrives after closing has begun within the same window", async () => {
    const released: { id: string; claim: string }[] = [];
    const store = new ClaimStore();
    store.set("r1", "c1", "agent");

    let finishFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      finishFirst = r;
    });

    const client = fakeClient(async (name, args) => {
      if (name === "runs.release") {
        const a = args as { params: { id: string }; body: { claim: string } };
        if (a.params.id === "r1") await firstGate;
        released.push({ id: a.params.id, claim: a.body.claim });
      }
      return makeRun("needs_takeover");
    });

    const closingPromise = store.releaseAll(async () => client, 500);
    // Simulate a late runs.claim response arriving while releaseAll is already in flight.
    const kept = store.set("r-late", "c-late", "agent", client);
    expect(kept).toBe(false);
    expect(store.size).toBe(0);
    finishFirst();
    await closingPromise;

    expect(released.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: "r-late", claim: "c-late" },
      { id: "r1", claim: "c1" },
    ]);
  });

  it("reconciles stored claims against run.controller and forgets expired or superseded claims", () => {
    const store = new ClaimStore();
    store.set("run-1", "c1", "agent-a");

    expect(
      store.reconcile(
        makeRun("needs_takeover", {
          controller: { name: "agent-a", via: "cli", since: "2026-12-26T00:00:00.000Z", lastActiveAt: "2026-12-26T00:00:00.000Z" },
        }),
      ),
    ).toBe(true);
    expect(store.get("run-1")).toBe("c1");

    // Claim expired (controller is null): must return false and forget the claim.
    expect(store.reconcile(makeRun("needs_takeover", { controller: null }))).toBe(false);
    expect(store.get("run-1")).toBeUndefined();

    // Someone else holds it: must return false and forget the claim.
    store.set("run-1", "c2", "agent-a");
    expect(
      store.reconcile(
        makeRun("needs_takeover", {
          controller: { name: "other-user", via: "web", since: "2026-12-26T00:00:00.000Z", lastActiveAt: "2026-12-26T00:00:00.000Z" },
        }),
      ),
    ).toBe(false);
    expect(store.get("run-1")).toBeUndefined();
  });

  it("stops waiting after timeoutMs if release hangs", async () => {
    const store = new ClaimStore();
    store.set("r1", "c1", "agent");
    const hanging = fakeClient(() => new Promise(() => {}));
    const started = Date.now();
    await store.releaseAll(async () => hanging, 50);
    expect(Date.now() - started).toBeLessThan(400);
    expect(store.size).toBe(0);
  });
});
