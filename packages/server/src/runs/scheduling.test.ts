import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "@baton/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ApiHarness, apiHarness } from "../testing/api-harness.ts";
import { type FakeRun, sampleInfo } from "../testing/fake-runs.ts";
import type { ToRunner } from "./protocol.ts";

let h: ApiHarness;
let api: Client;

beforeEach(async () => {
  h = await apiHarness();
  api = h.client;
  for (const [name, sites] of [
    ["upload-listing", ["app.example.com", "accounts.example.com"]],
    ["images-b", ["images-b.example.net", "accounts.example.com"]],
    ["images-a", ["images-a.example.net"]],
  ] as const) {
    const file = join(h.dir, `${name}.ts`);
    await writeFile(file, "// stand-in\n");
    h.runProcesses.infos.set(file, { ...sampleInfo(name), sites: [...sites] });
    await api.call("automations.add", { body: { path: file } });
  }
  await api.call("groups.create", { body: { name: "team" } });
  for (const p of ["acct-a", "acct-b", "acct-c"]) await api.call("profiles.create", { body: { name: p, group: "team" } });
});
afterEach(() => h.cleanup());

const proc = (i: number): FakeRun => {
  const r = h.runProcesses.runs[i];
  if (!r) throw new Error(`no run process #${i}`);
  return r;
};
const startOf = (r: FakeRun) => r.sent.find((m): m is Extract<ToRunner, { type: "start" }> => m.type === "start");
const get = (id: string) => api.call("runs.get", { params: { id } });
const start = async (automation: string, profile: string, extra: { priority?: number; notBefore?: string } = {}) =>
  (await api.call("runs.start", { body: { automation, profile, input: {}, ...extra } })).id;

describe("rest", () => {
  it("lets go of the browser, holds the profile, and wakes into the queue at its time", async () => {
    const first = await start("upload-listing", "acct-a");
    proc(0).emit({ type: "checkpoint", position: { step: "open", itemIndex: 1, restarts: 0 }, state: { n: 1 } });
    proc(0).emit({ type: "end", ending: { status: "resting", restMs: 20 * 60_000, state: { n: 1 } } });
    proc(0).exit(0);
    await expect.poll(async () => (await get(first)).status).toBe("resting");
    expect((await get(first)).notBefore).toBe("2026-11-22T10:20:00.000Z");
    expect(await api.call("browsers.list")).toEqual([]); // closed: nobody else used it
    const log = await api.call("runs.log", { params: { id: first } });
    expect(log.lines.at(-1)?.message).toMatch(/resting until 2026-11-22T10:20:00.000Z/);

    // The resting run holds its place: a run on the same profile and site waits.
    const second = await start("upload-listing", "acct-a");
    expect((await get(second)).waitingFor).toBe(`acct-a is busy with ${first} (one-per-site)`);

    h.advance(20 * 60_000);
    await h.runs.schedule();
    expect(await get(first)).toMatchObject({ status: "running" });
    expect(startOf(proc(1))).toMatchObject({ runId: first, position: { step: "open", itemIndex: 1 }, state: { n: 1 }, targetId: null });
    const types = (await api.call("events.list", { query: { limit: 500 } })).filter((e) => e.subject === first).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(["run.resting", "run.woke"]));
  });

  it("ends a break early on resume, and a resting run can be stopped", async () => {
    const id = await start("upload-listing", "acct-a");
    proc(0).emit({ type: "end", ending: { status: "resting", restMs: 60 * 60_000, state: {} } });
    await expect.poll(async () => (await get(id)).status).toBe("resting");
    await api.call("runs.resume", { params: { id }, body: {} });
    expect((await get(id)).status).toBe("running");

    const other = await start("upload-listing", "acct-b");
    proc(2).emit({ type: "end", ending: { status: "resting", restMs: 60 * 60_000, state: {} } });
    await expect.poll(async () => (await get(other)).status).toBe("resting");
    expect((await api.call("runs.stop", { params: { id: other } })).status).toBe("stopped");
  });
});

describe("the queue", () => {
  it("shares a profile between runs whose sites don't overlap", async () => {
    const a = await start("images-a", "acct-a");
    const b = await start("images-b", "acct-a");
    const c = await start("upload-listing", "acct-a"); // shares accounts.example.com with images-b
    expect([(await get(a)).status, (await get(b)).status, (await get(c)).status]).toEqual(["running", "running", "queued"]);
    expect((await get(c)).waitingFor).toBe(`acct-a is busy with ${b} (one-per-site)`);
    expect((await api.call("browsers.list")).length).toBe(1);
  });

  it("follows the group's rule", async () => {
    await api.call("groups.patch", { params: { name: "team" }, body: { set: { runsPerProfile: "one-at-a-time" } } });
    await start("images-a", "acct-a");
    const b = await start("images-b", "acct-a");
    expect((await get(b)).status).toBe("queued");
  });

  it("starts the higher priority first, and a start time is respected", async () => {
    await api.call("settings.patch", { body: { set: { maxBrowsers: 1 } } });
    const busy = await start("images-a", "acct-a");
    const low = await start("images-a", "acct-b", { priority: -5 });
    const later = await start("images-a", "acct-c", { priority: 10, notBefore: "2026-11-22T11:00:00.000Z" });
    const high = await start("images-a", "acct-c", { priority: 5 });
    expect((await get(later)).waitingFor).toBe("starts at 2026-11-22T11:00:00.000Z");
    expect((await get(high)).waitingFor).toBe("no free browser (1 of 1 in use)");

    proc(0).emit({ type: "end", ending: { status: "done", result: null, state: {} } });
    await expect.poll(async () => (await get(busy)).status).toBe("done");
    await expect.poll(async () => (await get(high)).status).toBe("running"); // the idle browser of acct-a made room
    expect((await get(low)).status).toBe("queued");

    await api.call("runs.patch", { params: { id: low }, body: { priority: 50 } });
    expect((await get(low)).priority).toBe(50);
  });

  it("takes the default priority from the profile's settings", async () => {
    await api.call("profiles.patch", { params: { name: "acct-b" }, body: { set: { defaultPriority: 7 } } });
    expect((await get(await start("images-a", "acct-b"))).priority).toBe(7);
  });
});

describe("start times", () => {
  it("moves a queued run's start time through the API, and starts it at once when cleared", async () => {
    const id = await start("upload-listing", "acct-a", { notBefore: "2026-11-22T12:00:00.000Z" });
    expect(await get(id)).toMatchObject({ status: "queued", waitingFor: expect.stringMatching(/12:00|not before/) });
    const later = await api.call("runs.patch", { params: { id }, body: { notBefore: "2026-11-22T13:00:00.000Z" } });
    expect(later).toMatchObject({ status: "queued", notBefore: "2026-11-22T13:00:00.000Z" });
    h.advance(2.5 * 60 * 60_000); // 12:30: past the old time, before the new one
    await h.runs.schedule();
    expect((await get(id)).status).toBe("queued");
    await api.call("runs.patch", { params: { id }, body: { notBefore: null } });
    await expect.poll(async () => (await get(id)).status).toBe("running");
    expect(h.runProcesses.runs).toHaveLength(1);
  });
  it("refuses a new start time once the run has started", async () => {
    const id = await start("upload-listing", "acct-a");
    expect((await get(id)).status).toBe("running");
    await expect(api.call("runs.patch", { params: { id }, body: { notBefore: "2026-11-22T13:00:00.000Z" } })).rejects.toThrow(
      /queued|resting/,
    );
  });
});

describe("the runs summary in the server status", () => {
  const summary = async () => (await api.call("status")).runs;

  it("is empty with no runs under way", async () => {
    expect(await summary()).toEqual({ queued: 0, running: 0, resting: 0, needsTakeover: 0, nextStartAt: null });
  });

  it("counts runs by status and gives the earliest start time of a waiting run", async () => {
    await start("upload-listing", "acct-a");
    await start("images-a", "acct-b", { notBefore: "2026-11-22T12:00:00.000Z" });
    await start("images-a", "acct-c", { notBefore: "2026-11-22T11:00:00.000Z" });
    expect(await summary()).toEqual({ queued: 2, running: 1, resting: 0, needsTakeover: 0, nextStartAt: "2026-11-22T11:00:00.000Z" });
  });

  it("gives a queued run with no start time as due since it was queued", async () => {
    await start("upload-listing", "acct-a");
    await start("upload-listing", "acct-a"); // waits: one run at a time on this profile and site
    expect(await summary()).toMatchObject({ queued: 1, running: 1, nextStartAt: "2026-11-22T10:00:00.000Z" });
  });
});

describe("server stop", () => {
  it("does not start queued runs or open browsers when closing browsers during stop", async () => {
    await api.call("settings.patch", { body: { set: { maxBrowsers: 1 } } });
    const waiting = await start("upload-listing", "acct-a");
    proc(0).emit({ type: "end", ending: { status: "needs_takeover", reason: "sign in", error: null, state: {} } });
    await expect.poll(async () => (await get(waiting)).status).toBe("needs_takeover");

    const queued = await start("images-a", "acct-b");
    expect((await get(queued)).status).toBe("queued");
    const launchesBeforeStop = h.os.launches.length;

    h.browsers.beginStop();
    h.runs.detachAll();
    await h.browsers.closeAll("server stopping");
    await h.runs.drain();

    expect((await get(waiting)).status).toBe("parked");
    expect((await get(queued)).status).toBe("queued");
    expect(h.os.launches).toHaveLength(launchesBeforeStop);
    expect(await h.browsers.list()).toEqual([]);

    await expect(api.call("runs.start", { body: { automation: "images-a", profile: "acct-c", input: {} } })).rejects.toThrow(/stopping/);
    await expect(api.call("runs.manual", { body: { profile: "acct-c" } })).rejects.toThrow(/stopping/);
    await expect(api.call("runs.resume", { params: { id: waiting }, body: {} })).rejects.toThrow(/stopping/);
    await expect(api.call("browser.open", { params: { name: "acct-c" }, body: {} })).rejects.toThrow(/stopping/);
  });

  it("does not start a run whose browser was still opening when the stop began", async () => {
    const launch = h.os.launcher.launch;
    let opening = () => {};
    let goOn = () => {};
    const isOpening = new Promise<void>((resolve) => {
      opening = resolve;
    });
    const mayGoOn = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    h.os.launcher.launch = async (request) => {
      opening();
      await mayGoOn;
      return launch.call(h.os.launcher, request);
    };
    const starting = start("upload-listing", "acct-a");
    await isOpening;
    h.browsers.beginStop();
    h.runs.detachAll();
    const closing = h.browsers.closeAll("server stopping");
    goOn();
    await closing;
    expect((await get(await starting)).status).toBe("queued");
    expect(h.runProcesses.runs).toHaveLength(0);
    expect(await h.browsers.list()).toEqual([]);
  });
});
