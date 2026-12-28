import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiError, type Client, type PageCommand } from "@baton/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ApiHarness, apiHarness } from "../testing/api-harness.ts";
import { type FakeRun, sampleInfo } from "../testing/fake-runs.ts";
import type { ToRunner } from "./protocol.ts";

let h: ApiHarness;
let api: Client;

async function setUp(options?: Parameters<typeof apiHarness>[0]) {
  h = await apiHarness(options);
  api = h.client;
  const file = join(h.dir, "upload-listing.ts");
  await writeFile(file, "// stand-in\n");
  h.runProcesses.infos.set(file, sampleInfo("upload-listing"));
  await api.call("groups.create", { body: { name: "team" } });
  await api.call("profiles.create", { body: { name: "acct-a", group: "team" } });
  await api.call("automations.add", { body: { path: file } });
}
beforeEach(() => setUp());
afterEach(() => h.cleanup());

const proc = (i: number): FakeRun => {
  const r = h.runProcesses.runs[i];
  if (!r) throw new Error(`no run process #${i}`);
  return r;
};
const startOf = (r: FakeRun) => r.sent.find((m): m is Extract<ToRunner, { type: "start" }> => m.type === "start");
const get = (id: string) => api.call("runs.get", { params: { id } });
const code = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: unknown) => (e instanceof ApiError ? `${e.code}: ${e.message}` : String(e)),
  );

/** A run stopped at `submit` (item 0), with its tab T1 kept. */
async function waiting(): Promise<string> {
  const run = await api.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
  const p = proc(0);
  p.emit({ type: "tab", targetId: "T1" });
  p.emit({ type: "checkpoint", position: { step: "submit", itemIndex: 0, restarts: 0 }, state: { n: 1 } });
  p.emit({ type: "started", step: "submit", itemIndex: 0, itemsTotal: null });
  p.emit({ type: "end", ending: { status: "needs_takeover", reason: "no Submit button", error: null, state: { n: 1 } } });
  p.exit(0);
  await expect.poll(async () => (await get(run.id)).status).toBe("needs_takeover");
  return run.id;
}

/** Another waiting run, started after `waiting()`, of a second profile. */
async function waitingToo(): Promise<string> {
  await api.call("profiles.create", { body: { name: "acct-b", group: "team" } });
  const run = await api.call("runs.start", { body: { automation: "upload-listing", profile: "acct-b", input: {} } });
  const p = proc(1);
  p.emit({ type: "end", ending: { status: "needs_takeover", reason: "stuck", error: null, state: {} } });
  p.exit(0);
  await expect.poll(async () => (await get(run.id)).status).toBe("needs_takeover");
  return run.id;
}

describe("claiming", () => {
  it("gives one controller at a time, by claim id", async () => {
    const id = await waiting();
    const { claimId, run } = await api.call("runs.claim", { params: { id }, body: { as: "my-agent" } });
    expect(run.controller).toMatchObject({ name: "my-agent", via: "cli" });
    expect(JSON.stringify(run)).not.toContain(claimId); // only the claimer ever sees it
    expect(await code(api.call("runs.claim", { params: { id }, body: { as: "other-agent" } }))).toMatch(
      /conflict: .*controlled by my-agent \(CLI\)/,
    );
    expect(await code(api.call("runs.resume", { params: { id }, body: {} }))).toMatch(/pass their claim/);
    expect(await code(api.call("runs.resume", { params: { id }, body: { claim: "cl_wrong" } }))).toMatch(/not by this claim/);

    await api.call("runs.release", { params: { id }, body: { claim: claimId } });
    expect((await get(id)).controller).toBeNull();
    expect(await code(api.call("runs.touch", { params: { id }, body: { claim: claimId } }))).toMatch(/claim .* has ended/);
    const types = (await api.call("events.list")).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(["run.claimed", "run.released"]));
  });

  it("refuses a claim on a run that is only queued", async () => {
    await api.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    const queued = await api.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    expect(await code(api.call("runs.claim", { params: { id: queued.id }, body: { as: "my-agent" } }))).toMatch(
      /isn't waiting for a takeover \(it's queued\)/,
    );
  });

  it("ends an agent's unused claim after claimIdleMin; the run waits again and the takeover event fires again", async () => {
    await api.call("settings.patch", { body: { set: { claimIdleMin: 30 } } });
    const id = await waiting();
    const { claimId } = await api.call("runs.claim", { params: { id }, body: { as: "my-agent" } });
    h.advance(20 * 60_000);
    await api.call("runs.touch", { params: { id }, body: { claim: claimId } });
    h.advance(29 * 60_000);
    await h.runs.tick();
    expect((await get(id)).controller?.name).toBe("my-agent");
    h.advance(2 * 60_000);
    await h.runs.tick();
    expect((await get(id)).controller).toBeNull();
    const again = (await api.call("events.list")).filter((e) => e.type === "run.needs_takeover" && e.subject === id);
    expect(again).toHaveLength(2);
  });
});

describe("resuming", () => {
  it("goes on at the unfinished step in the same tab, with the step handed to the automation as cut off", async () => {
    const id = await waiting();
    const { claimId } = await api.call("runs.claim", { params: { id }, body: { as: "my-agent" } });
    const resumed = await api.call("runs.resume", { params: { id }, body: { claim: claimId } });
    expect(resumed).toMatchObject({ status: "running", controller: null });
    expect(startOf(proc(1))).toMatchObject({
      position: { step: "submit", itemIndex: 0 },
      unfinishedStep: "submit",
      targetId: "T1",
      state: { n: 1 },
    });
  });

  it("goes on exactly at a chosen step, asking nothing", async () => {
    const id = await waiting();
    await api.call("runs.resume", { params: { id }, body: { from: "open" } }); // nobody held it: no claim needed
    expect(startOf(proc(1))).toMatchObject({ position: { step: "open", itemIndex: 0 }, unfinishedStep: null });
    expect(await code(api.call("runs.resume", { params: { id }, body: {} }))).toMatch(/isn't waiting, parked or resting/);
  });

  it("refuses a step the automation doesn't have", async () => {
    const id = await waiting();
    expect(await code(api.call("runs.resume", { params: { id }, body: { from: "nope" } }))).toMatch(
      /invalid: "nope" is not a step .*open, submit/,
    );
  });
});

describe("resuming when the browser is gone", () => {
  const holders = async () => (await api.call("browsers.list"))[0]?.holders.map((x) => x.id);

  it("waits its turn when it can't have a browser, and goes on in a new tab", async () => {
    const id = await waiting();
    const hold = vi.spyOn(h.browsers, "holdForRun");
    hold.mockRejectedValueOnce(new ApiError("over_limit", "all browsers are in use"));
    hold.mockRejectedValueOnce(new ApiError("over_limit", "all browsers are in use"));
    expect(await api.call("runs.resume", { params: { id }, body: {} })).toMatchObject({ status: "queued", controller: null });
    const log = await api.call("runs.log", { params: { id } });
    expect(log.lines.at(-1)?.message).toBe("its browser isn't open any more; queued to go on in a new tab");

    await h.runs.schedule();
    expect((await get(id)).status).toBe("running");
    expect(startOf(proc(1))).toMatchObject({ targetId: null, unfinishedStep: "submit", state: { n: 1 } });
    expect(await holders()).toEqual([id]);
  });

  it("isn't parked by its old browser closing at that moment, and keeps its hold on the new one", async () => {
    const id = await waiting();
    const closing = h.browsers.close("acct-a", { force: true });
    await Promise.all([closing, api.call("runs.resume", { params: { id }, body: {} })]);
    await expect.poll(async () => (await get(id)).status).toBe("running");
    await new Promise((r) => setTimeout(r, 20));
    expect((await get(id)).status).toBe("running");
    expect(await holders()).toEqual([id]);
    expect((await api.call("events.list")).filter((e) => e.type === "run.parked")).toEqual([]);
  });

  /** Makes the next `holdForRun` wait until `open` is called. */
  function slowBrowser() {
    const real = h.browsers.holdForRun;
    const slow = { waiting: false, open: () => {} };
    vi.spyOn(h.browsers, "holdForRun").mockImplementationOnce(async (...args) => {
      slow.waiting = true;
      await new Promise<void>((resolve) => (slow.open = resolve));
      return real(...args);
    });
    return slow;
  }

  it("is stopped for good when it's stopped while its browser opens, and is resumed only once", async () => {
    const id = await waiting();
    const slow = slowBrowser();
    const first = api.call("runs.resume", { params: { id }, body: {} });
    await expect.poll(() => slow.waiting).toBe(true);
    const second = code(api.call("runs.resume", { params: { id }, body: {} }));
    const stopped = api.call("runs.stop", { params: { id } });
    slow.open();
    await first;
    expect(await second).toMatch(/isn't waiting, parked or resting/);
    expect(proc(1).sent.at(-1)).toEqual({ type: "stop" });
    proc(1).emit({ type: "end", ending: { status: "stopped" } });
    proc(1).exit(0);
    expect(await stopped).toMatchObject({ status: "stopped" });
    expect(h.runProcesses.runs).toHaveLength(2);
    expect(await holders()).toEqual([]);
  });

  it("doesn't wait for another run's browser to open", async () => {
    const id = await waiting();
    await api.call("profiles.create", { body: { name: "acct-b", group: "team" } });
    const slow = slowBrowser();
    const other = api.call("runs.start", { body: { automation: "upload-listing", profile: "acct-b", input: {} } });
    await expect.poll(() => slow.waiting).toBe(true);
    expect(await api.call("runs.resume", { params: { id }, body: {} })).toMatchObject({ status: "running" });
    slow.open();
    await other;
  });

  it("asks the script when someone wants control while the browser opens", async () => {
    const id = await waiting();
    const slow = slowBrowser();
    const resumed = api.call("runs.resume", { params: { id }, body: {} });
    await expect.poll(() => slow.waiting).toBe(true);
    const claimed = api.call("runs.claim", { params: { id }, body: { as: "my-agent" } });
    slow.open();
    await resumed;
    await claimed;
    expect(await get(id)).toMatchObject({ status: "running", controller: null, controlRequest: { name: "my-agent" } });
  });

  it("is parked when the browser closed and resuming failed", async () => {
    const id = await waiting();
    const real = h.repos.automations.get;
    let go: (() => void) | null = null;
    vi.spyOn(h.repos.automations, "get").mockImplementationOnce(async (name) => {
      await new Promise<void>((resolve) => (go = resolve));
      const automation = await real(name);
      return automation && { ...automation, info: null };
    });
    const resumed = code(api.call("runs.resume", { params: { id }, body: {} }));
    await expect.poll(() => go !== null).toBe(true);
    await h.browsers.close("acct-a", { force: true });
    (go as (() => void) | null)?.();
    expect(await resumed).toMatch(/isn't loaded/);
    await expect.poll(async () => (await get(id)).status).toBe("parked");
  });

  it("stays stopped when a parked run is stopped while it's being resumed", async () => {
    const id = await waiting();
    await api.call("runs.park", { params: { id }, body: {} });
    const add = h.repos.events.add;
    let go: (() => void) | null = null;
    vi.spyOn(h.repos.events, "add").mockImplementationOnce(async (e) => {
      await new Promise<void>((resolve) => (go = resolve));
      return add(e);
    });
    const resumed = api.call("runs.resume", { params: { id }, body: {} });
    await expect.poll(() => go !== null).toBe(true);
    const stopped = api.call("runs.stop", { params: { id } });
    (go as (() => void) | null)?.();
    await Promise.all([resumed, stopped]);
    await new Promise((r) => setTimeout(r, 80));
    expect((await get(id)).status).toBe("stopped");
    expect(await holders()).toEqual([]);
  });
});

describe("parking", () => {
  it("closes the tab, lets go of the browser, and resumes later through the queue in a new tab", async () => {
    const id = await waiting();
    const parked = await api.call("runs.park", { params: { id }, body: { reason: "needs a sign-in" } });
    expect(parked).toMatchObject({ status: "parked", reason: "needs a sign-in" });
    expect(h.closedTabs).toEqual(["T1"]);
    expect((await api.call("browsers.list"))[0]?.holders).toEqual([]);

    await api.call("runs.resume", { params: { id }, body: {} });
    expect((await get(id)).status).toBe("running");
    expect(startOf(proc(1))).toMatchObject({ targetId: null, unfinishedStep: "submit" });
  });

  it("parks a run nobody takes over within the takeover timeout, counting only while nobody holds it", async () => {
    await api.call("settings.patch", { body: { set: { takeoverTimeoutMin: 30 } } });
    const id = await waiting();
    h.advance(20 * 60_000);
    const { claimId } = await api.call("runs.claim", { params: { id }, body: { as: "my-agent" } });
    h.advance(25 * 60_000);
    await api.call("runs.release", { params: { id }, body: { claim: claimId } });
    h.advance(29 * 60_000);
    await h.runs.tick();
    expect((await get(id)).status).toBe("needs_takeover");
    h.advance(2 * 60_000);
    await h.runs.tick();
    expect(await get(id)).toMatchObject({ status: "parked", reason: expect.stringMatching(/nobody took it over within 30 min/) });
  });

  it("still checks the other runs when the check of one fails, and reports that one", async () => {
    await h.cleanup();
    const errors: string[] = [];
    await setUp({ onError: (context, e) => errors.push(`${context}: ${(e as Error).message}`) });
    await api.call("settings.patch", { body: { set: { takeoverTimeoutMin: 30 } } });
    const [first, second] = [await waiting(), await waitingToo()];
    h.advance(31 * 60_000);
    const real = h.browsers.portOf;
    const profileId = (await h.repos.runs.get(first))?.profileId;
    vi.spyOn(h.browsers, "portOf").mockImplementation(async (id) => {
      if (id === profileId) throw new Error("no answer");
      return real(id);
    });
    await h.runs.tick();
    expect((await get(second)).status).toBe("parked");
    expect((await get(first)).status).toBe("needs_takeover");
    expect(errors).toEqual([`checking waiting run ${first}: no answer`]);
  });

  it("never parks with the timeout set to wait forever", async () => {
    await api.call("settings.patch", { body: { set: { takeoverTimeoutMin: null } } });
    const id = await waiting();
    h.advance(48 * 60 * 60_000);
    await h.runs.tick();
    expect((await get(id)).status).toBe("needs_takeover");
  });

  it("lets a parked run be stopped", async () => {
    const id = await waiting();
    await api.call("runs.park", { params: { id }, body: {} });
    expect((await api.call("runs.stop", { params: { id } })).status).toBe("stopped");
  });
});

describe("taking control from the running script", () => {
  const running = async () => (await api.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } })).id;

  it("asks the script, and the requester is in control once it stops", async () => {
    const id = await running();
    const { claimId, run } = await api.call("runs.claim", { params: { id }, body: { as: "a person", when: "item" } });
    expect(run).toMatchObject({ status: "running", controller: null, controlRequest: { name: "a person", via: "cli", when: "item" } });
    expect(proc(0).sent.at(-1)).toEqual({ type: "control", request: { when: "item", by: "a person" } });
    expect(await code(api.call("runs.claim", { params: { id }, body: { as: "my-agent" } }))).toMatch(
      /a person has already asked for control/,
    );

    proc(0).emit({ type: "end", ending: { status: "needs_takeover", reason: "handed to a person after item 1", error: null, state: {} } });
    proc(0).exit(0);
    await expect.poll(async () => (await get(id)).status).toBe("needs_takeover");
    expect(await get(id)).toMatchObject({ controller: { name: "a person" }, controlRequest: null });
    await api.call("runs.touch", { params: { id }, body: { claim: claimId } }); // the claim works from now on
  });

  it("cancels a request that hasn't been granted, and the script carries on", async () => {
    const id = await running();
    const { claimId } = await api.call("runs.claim", { params: { id }, body: { as: "my-agent", when: "step" } });
    const after = await api.call("runs.release", { params: { id }, body: { claim: claimId } });
    expect(after).toMatchObject({ status: "running", controlRequest: null });
    expect(proc(0).sent.at(-1)).toEqual({ type: "control", request: null });
  });

  it("drops the request when the run ends another way", async () => {
    const id = await running();
    await api.call("runs.claim", { params: { id }, body: { as: "my-agent", when: "step" } });
    proc(0).emit({ type: "end", ending: { status: "done", result: null, state: {} } });
    await expect.poll(async () => (await get(id)).status).toBe("done");
    expect((await get(id)).controlRequest).toBeNull();
  });
});

describe("a run that ends just as something is asked of it", () => {
  /** A running run; its next read by the server waits until `go` is called. */
  async function runningWithSlowRead() {
    const { id } = await api.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    proc(0).emit({ type: "tab", targetId: "T1" });
    await expect.poll(async () => (await h.repos.runs.get(id))?.targetId).toBe("T1");
    const real = h.repos.runs.get;
    const slow: { go: (() => void) | null } = { go: null };
    vi.spyOn(h.repos.runs, "get").mockImplementationOnce(async (runId) => {
      const run = await real(runId);
      await new Promise<void>((resolve) => (slow.go = resolve));
      return run;
    });
    return { id, slow };
  }
  const pause = () => new Promise((r) => setTimeout(r, 20));
  const holders = async () => (await api.call("browsers.list"))[0]?.holders.map((x) => x.id);

  it("leaves no request for control on a run that's done", async () => {
    const { id, slow } = await runningWithSlowRead();
    const claimed = api.call("runs.claim", { params: { id }, body: { as: "my-agent" } });
    await expect.poll(() => slow.go !== null).toBe(true);
    proc(0).emit({ type: "end", ending: { status: "done", result: "ok", state: {} } });
    await pause();
    slow.go?.();
    await claimed;
    await expect.poll(async () => (await get(id)).status).toBe("done");
    expect((await get(id)).controlRequest).toBeNull();
  });

  it.each([
    { status: "needs_takeover" as const, reason: "signed out", error: null, state: {}, resumesWhenSolved: true },
    { status: "resting" as const, restMs: 60_000, state: {} },
  ])("is stopped for good, not $status, and lets go of its browser", async (ending) => {
    const { id, slow } = await runningWithSlowRead();
    const stopped = api.call("runs.stop", { params: { id } });
    await expect.poll(() => slow.go !== null).toBe(true);
    proc(0).emit({ type: "end", ending });
    await pause();
    slow.go?.();
    await expect.poll(() => proc(0).sent.at(-1)).toEqual({ type: "stop" });
    proc(0).exit(0);
    expect(await stopped).toMatchObject({ status: "stopped" });
    expect(await holders()).toEqual([]);
    expect(h.closedTabs).toEqual(ending.status === "needs_takeover" ? ["T1"] : []);
    expect((await api.call("events.list")).filter((e) => e.type === "run.needs_takeover")).toEqual([]);
  });
});

describe("a resumed run's processes", () => {
  it("ignores the old process's exit arriving after the new one started", async () => {
    const run = await api.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    const old = proc(0);
    old.emit({ type: "end", ending: { status: "needs_takeover", reason: "stuck", error: null, state: {} } });
    await expect.poll(async () => (await get(run.id)).status).toBe("needs_takeover");
    await api.call("runs.resume", { params: { id: run.id }, body: {} });
    old.exit(0); // late
    await new Promise((r) => setTimeout(r, 50));
    expect((await get(run.id)).status).toBe("running");
    proc(1).emit({ type: "end", ending: { status: "done", result: null, state: {} } });
    await expect.poll(async () => (await get(run.id)).status).toBe("done");
  });
});

describe("resuming when solved", () => {
  /** A run waiting at `submit` whose process stays to check an `until`. */
  async function solvable(): Promise<string> {
    const run = await api.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    const p = proc(0);
    p.emit({ type: "tab", targetId: "T1" });
    p.emit({ type: "started", step: "submit", itemIndex: 0, itemsTotal: null });
    p.emit({
      type: "end",
      ending: { status: "needs_takeover", reason: "signed out: sign in again", error: null, state: {}, resumesWhenSolved: true },
    });
    await expect.poll(async () => (await get(run.id)).status).toBe("needs_takeover");
    return run.id;
  }
  const watchMessages = (r: FakeRun) => r.sent.filter((m) => m.type === "watch").map((m) => m.type === "watch" && m.on);

  it("is checked while nobody holds the run, and resumed in the same tab once it passes", async () => {
    const id = await solvable();
    expect((await get(id)).solveCheck).toEqual({ state: "watching", resumesAt: null });
    expect(watchMessages(proc(0))).toEqual([true]);
    const takeover = (await api.call("events.list")).find((e) => e.type === "run.needs_takeover");
    expect(takeover?.data).toMatchObject({ resumesWhenSolved: true });

    proc(0).emit({ type: "solved" });
    await expect.poll(async () => (await get(id)).status).toBe("running");
    expect(proc(0).sent.at(-1)).toEqual({ type: "stop" });
    expect(startOf(proc(1))).toMatchObject({ targetId: "T1", unfinishedStep: "submit" });
    const log = await api.call("runs.log", { params: { id } });
    expect(log.lines.map((l) => l.message)).toEqual(
      expect.arrayContaining(["solved (signed out: sign in again): resuming", "resumed at submit (item 1) by baton"]),
    );
    expect((await api.call("events.list")).find((e) => e.type === "run.resumed")?.data).toMatchObject({ by: "baton" });
    // Baton's own doing, though the check's answer came from the script's process.
    expect(await h.audit.page({ action: "run.resume" }, { limit: 10 })).toMatchObject([{ via: "system", user: null }]);
  });

  it("gives a person in the live view a few seconds to keep control", async () => {
    const id = await solvable();
    const { claimId } = await h.runs.claim(id, "Sam", "web");
    expect(watchMessages(proc(0))).toEqual([true, true]);
    proc(0).emit({ type: "solved" });
    await expect.poll(async () => (await get(id)).solveCheck?.state).toBe("solved");
    expect(await h.runs.tabOwner("acct-a", "T1")).toMatchObject({ resumesAt: expect.any(String) });
    await api.call("runs.keep", { params: { id }, body: { claim: claimId } });
    expect((await get(id)).solveCheck).toEqual({ state: "paused", resumesAt: null });
    expect(watchMessages(proc(0)).at(-1)).toBe(false);
    await new Promise((r) => setTimeout(r, 120));
    expect((await get(id)).status).toBe("needs_takeover");

    // Released: checked again, and resumed when it passes.
    await api.call("runs.release", { params: { id }, body: { claim: claimId } });
    expect(watchMessages(proc(0)).at(-1)).toBe(true);
    proc(0).emit({ type: "solved" });
    await expect.poll(async () => (await get(id)).status).toBe("running");
  });

  it("resumes after the grace time when the person doesn't keep control", async () => {
    const id = await solvable();
    await h.runs.claim(id, "Sam", "web");
    proc(0).emit({ type: "solved" });
    await expect.poll(async () => (await get(id)).status).toBe("running");
    expect((await get(id)).controller).toBeNull();
  });

  it("goes on in a new tab when its browser can't be had at that moment", async () => {
    const id = await solvable();
    vi.spyOn(h.browsers, "holdForRun").mockRejectedValueOnce(new ApiError("conflict", "the browser of acct-a is closing"));
    proc(0).emit({ type: "solved" });
    await expect.poll(async () => (await get(id)).status).toBe("running");
    expect(startOf(proc(1))).toMatchObject({ targetId: null, unfinishedStep: "submit" });
  });

  it("says why and calls for someone when it's solved but can't be resumed", async () => {
    const id = await solvable();
    const automation = await h.repos.automations.get("upload-listing");
    if (!automation) throw new Error("no automation");
    await h.repos.automations.put({ ...automation, info: null });
    proc(0).emit({ type: "solved" });
    const reason = "solved, but baton couldn't resume it: automation upload-listing isn't loaded; reload it first";
    await expect.poll(async () => (await get(id)).reason).toBe(reason);
    expect(await get(id)).toMatchObject({ status: "needs_takeover", solveCheck: { state: "paused" } });
    await expect
      .poll(async () => (await api.call("events.list")).filter((e) => e.type === "run.needs_takeover").map((e) => e.data))
      .toContainEqual(expect.objectContaining({ reason, again: true }));

    // Fixed: it can be resumed as usual, also by the check after someone had it.
    await h.repos.automations.put(automation);
    const { claimId } = await h.runs.claim(id, "Sam", "web");
    await api.call("runs.release", { params: { id }, body: { claim: claimId } });
    expect((await get(id)).solveCheck?.state).toBe("watching");
    proc(0).emit({ type: "solved" });
    await expect.poll(async () => (await get(id)).status).toBe("running");
  });

  it("isn't checked while an agent holds the run", async () => {
    const id = await solvable();
    const { claimId } = await api.call("runs.claim", { params: { id }, body: { as: "my-agent" } });
    expect(watchMessages(proc(0)).at(-1)).toBe(false);
    expect((await get(id)).solveCheck).toEqual({ state: "paused", resumesAt: null });
    await api.call("runs.resume", { params: { id }, body: { claim: claimId } });
    expect(proc(0).sent.at(-1)).toEqual({ type: "stop" });
    expect(h.runProcesses.runs).toHaveLength(2);
  });

  it("ends the check when the run is parked or stopped, and keep needs a check", async () => {
    const id = await solvable();
    await api.call("runs.stop", { params: { id } });
    expect(proc(0).sent.at(-1)).toEqual({ type: "stop" });
    expect((await get(id)).solveCheck).toBeNull();

    const plain = await waitingSecond();
    const { claimId } = await api.call("runs.claim", { params: { id: plain }, body: { as: "my-agent" } });
    expect(await code(api.call("runs.keep", { params: { id: plain }, body: { claim: claimId } }))).toMatch(/doesn't resume by itself/);
  });

  /** A second waiting run (the first one ended), without an `until`. */
  async function waitingSecond(): Promise<string> {
    const run = await api.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    const p = proc(h.runProcesses.runs.length - 1);
    p.emit({ type: "end", ending: { status: "needs_takeover", reason: "stuck", error: null, state: {} } });
    p.exit(0);
    await expect.poll(async () => (await get(run.id)).status).toBe("needs_takeover");
    return run.id;
  }
});

describe("handing over at the end", () => {
  /** A run started with handoverAtEnd that did its two items and now waits, with its tab T1 kept. */
  async function heldAtEnd(): Promise<string> {
    const run = await api.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {}, handoverAtEnd: true } });
    expect(run.handoverAtEnd).toBe(true);
    const p = proc(0);
    expect(startOf(p)?.handoverAtEnd).toBe(true);
    p.emit({ type: "tab", targetId: "T1" });
    p.emit({ type: "started", step: "submit", itemIndex: 1, itemsTotal: 2 });
    p.emit({ type: "checkpoint", position: { step: "open", itemIndex: 2, restarts: 0 }, state: { n: 2 } });
    p.emit({
      type: "end",
      ending: {
        status: "needs_takeover",
        reason: "all done; waiting for a look before it finishes",
        error: null,
        state: { n: 2 },
        atEnd: true,
      },
    });
    p.exit(0);
    await expect.poll(async () => (await get(run.id)).status).toBe("needs_takeover");
    return run.id;
  }

  it("waits for a takeover after the last item, and says so (also to hooks)", async () => {
    const id = await heldAtEnd();
    expect(await get(id)).toMatchObject({ atEnd: true, reason: "all done; waiting for a look before it finishes" });
    const event = (await api.call("events.list")).find((e) => e.type === "run.needs_takeover" && e.subject === id);
    expect(event?.data).toMatchObject({ atEnd: true });
  });

  it("finishes when resumed: in the same tab, past the last item", async () => {
    const id = await heldAtEnd();
    const { claimId } = await api.call("runs.claim", { params: { id }, body: { as: "my-agent" } });
    expect(await code(api.call("runs.resume", { params: { id }, body: { claim: claimId, from: "open" } }))).toMatch(
      /has done all its items: resume to finish it, or give --item/,
    );
    const resumed = await api.call("runs.resume", { params: { id }, body: { claim: claimId } });
    expect(resumed).toMatchObject({ status: "running", atEnd: false });
    expect(startOf(proc(1))).toMatchObject({ targetId: "T1", position: { step: "open", itemIndex: 2 }, handoverAtEnd: true });
    proc(1).emit({ type: "end", ending: { status: "done", result: 2, state: { n: 2 } } });
    proc(1).exit(0);
    await expect.poll(async () => (await get(id)).status).toBe("done");
    expect((await api.call("runs.log", { params: { id } })).lines.map((l) => l.message)).toContain("finishing by my-agent");
  });

  it("runs an item again with --item", async () => {
    const id = await heldAtEnd();
    await api.call("runs.resume", { params: { id }, body: { item: 1, from: "submit" } });
    expect(startOf(proc(1))?.position).toEqual({ step: "submit", itemIndex: 1, restarts: 0 });
  });

  it("finishes (instead of parking) when nobody comes within the takeover timeout", async () => {
    await api.call("settings.patch", { body: { set: { takeoverTimeoutMin: 30 } } });
    const id = await heldAtEnd();
    h.advance(31 * 60_000);
    await h.runs.tick();
    expect((await get(id)).status).toBe("running");
    expect(startOf(proc(1))?.position).toMatchObject({ itemIndex: 2 });
  });

  it("is parked, saying why, when it can't finish by itself then", async () => {
    await api.call("settings.patch", { body: { set: { takeoverTimeoutMin: 30 } } });
    const id = await heldAtEnd();
    const real = h.repos.automations.get;
    vi.spyOn(h.repos.automations, "get").mockImplementation(async (name) => {
      const automation = await real(name);
      return automation && { ...automation, info: null };
    });
    h.advance(31 * 60_000);
    await h.runs.tick();
    expect(await get(id)).toMatchObject({
      status: "parked",
      reason: expect.stringMatching(/^nobody took it over within 30 min, and it couldn't finish by itself: .* isn't loaded/),
    });
    expect(h.closedTabs).toEqual(["T1"]);
    expect((await h.repos.runs.get(id))?.atEnd).toBe(true); // resumed later, it finishes
  });
});

describe("manual runs", () => {
  it("open a tab with baton's own automation, skip the global hooks, and end when resumed", async () => {
    const run = await api.call("runs.manual", { body: { profile: "acct-a", url: "https://app.example.com/listings" } });
    expect(run).toMatchObject({ automation: "manual", handoverAtEnd: true, input: { url: "https://app.example.com/listings" } });
    const p = proc(0);
    expect(startOf(p)).toMatchObject({ automationPath: "baton:manual", handoverAtEnd: true });
    p.emit({ type: "tab", targetId: "T1" });
    p.emit({ type: "checkpoint", position: { step: "open", itemIndex: 1, restarts: 0 }, state: {} });
    p.emit({ type: "end", ending: { status: "needs_takeover", reason: "all done", error: null, state: {}, atEnd: true } });
    p.exit(0);
    await expect.poll(async () => (await get(run.id)).status).toBe("needs_takeover");
    const { claimId } = await api.call("runs.claim", { params: { id: run.id }, body: { as: "my-agent" } });
    // Not registered, yet it resumes (its steps are baton's own).
    await api.call("runs.resume", { params: { id: run.id }, body: { claim: claimId } });
    expect(startOf(proc(1))).toMatchObject({ automationPath: "baton:manual", targetId: "T1" });
  });

  it("can't be started as an automation, and no automation may take its name", async () => {
    expect(await code(api.call("runs.start", { body: { automation: "manual", profile: "acct-a", input: {} } }))).toMatch(
      /not_found: .*baton takeover start/,
    );
    const file = join(h.dir, "manual.ts");
    await writeFile(file, "// stand-in\n");
    h.runProcesses.infos.set(file, sampleInfo("manual"));
    expect(await code(api.call("automations.add", { body: { path: file } }))).toMatch(/conflict: "manual" is baton's own/);
  });
});

describe("page commands", () => {
  /** A claimed run waiting at `submit`, ready for page commands. */
  async function claimed(): Promise<{ id: string; claimId: string }> {
    const id = await waiting();
    const { claimId } = await api.call("runs.claim", { params: { id }, body: { as: "my-agent" } });
    return { id, claimId };
  }

  /** Starts a page command and plays its page-tool process; `outcome` settles with the result or the error. */
  async function startPage(id: string, claimId: string, command: PageCommand) {
    const outcome = api.call("runs.page", { params: { id }, body: { claim: claimId, command } }).then(
      (value) => ({ value, error: undefined }),
      (error: unknown) => ({ value: undefined, error }),
    );
    await expect.poll(() => h.runProcesses.runs.length).toBe(2);
    const tool = proc(1);
    await expect.poll(() => tool.sent.some((m) => m.type === "tool")).toBe(true);
    const cmd = tool.sent.find((m): m is Extract<ToRunner, { type: "tool" }> => m.type === "tool");
    if (!cmd) throw new Error("no tool command sent");
    return { outcome, tool, cmdId: cmd.id };
  }

  const result = (file: string | null) => ({ url: "https://app.example.com/listings/new", title: "New listing", text: null, file });

  it("has the maskers of a page command's entries built before they are written", async () => {
    const { id, claimId } = await claimed();
    const change = vi.spyOn(h.audit, "change");
    const { outcome, tool } = await startPage(id, claimId, { kind: "snapshot" });
    const written = change.mock.calls.flatMap(([, ahead]) => ahead ?? []).filter((e) => e.action === "run.page");
    expect(written).toMatchObject([{ extra: expect.any(Array) }]);
    tool.exit(0);
    await outcome;
  });

  it("hands the result over when the file, tool_done and exit arrive together", async () => {
    const { id, claimId } = await claimed();
    const { outcome, tool, cmdId } = await startPage(id, claimId, { kind: "screenshot" });
    tool.emit({ type: "file", name: "takeover-1.png", data: new Uint8Array([1, 2, 3]) });
    tool.emit({ type: "tool_done", id: cmdId, result: result("takeover-1.png") });
    tool.exit(0);

    const { value, error } = await outcome;
    expect(error).toBeUndefined();
    expect(value).toMatchObject({ file: { name: "takeover-1.png", path: join(h.paths.runDir(id), "takeover-1.png") } });
    expect(await readFile(join(h.paths.runDir(id), "takeover-1.png"))).toEqual(Buffer.from([1, 2, 3]));
  });

  it("still reports that the process ended when it exits without tool_done", async () => {
    const { id, claimId } = await claimed();
    const { outcome, tool } = await startPage(id, claimId, { kind: "snapshot" });
    tool.emit({ type: "file", name: "takeover-2.png", data: new Uint8Array([4]) });
    tool.exit(0);

    const { error } = await outcome;
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "internal", message: expect.stringMatching(/page command's process ended \(exit code 0\)/) });
    expect(await readFile(join(h.paths.runDir(id), "takeover-2.png"))).toEqual(Buffer.from([4]));
  });

  it("says the file couldn't be saved when a write fails, with no unhandled rejection", async () => {
    const { id, claimId } = await claimed();
    await mkdir(join(h.paths.runDir(id), "takeover-blocked.png"), { recursive: true });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { outcome, tool, cmdId } = await startPage(id, claimId, { kind: "screenshot" });
      tool.emit({ type: "file", name: "takeover-blocked.png", data: new Uint8Array([5]) });
      tool.emit({ type: "tool_done", id: cmdId, result: result("takeover-blocked.png") });

      const { error } = await outcome;
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ code: "internal", message: expect.stringMatching(/couldn't be saved/) });
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
