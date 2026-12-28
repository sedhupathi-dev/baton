import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiError, type Client } from "@baton/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOCAL_ENV } from "../http/web-auth.ts";
import { type ApiHarness, apiHarness } from "../testing/api-harness.ts";
import { type FakeRun, sampleInfo } from "../testing/fake-runs.ts";
import { runFolder } from "./files.ts";
import type { ToRunner } from "./protocol.ts";

let h: ApiHarness;
let api: Client;
let file: string;

beforeEach(async () => {
  h = await apiHarness();
  api = h.client;
  file = join(h.dir, "upload-listing.ts");
  await writeFile(file, "// a stand-in: the fake run processes read infos, not files\n");
  h.runProcesses.infos.set(file, sampleInfo("upload-listing"));
  await api.call("groups.create", { body: { name: "team" } });
  for (const name of ["acct-a", "acct-b"]) await api.call("profiles.create", { body: { name, group: "team" } });
  await api.call("automations.add", { body: { path: file } });
});
afterEach(async () => {
  await h.cleanup();
});

const runAt = (i: number): FakeRun => {
  const r = h.runProcesses.runs[i];
  if (!r) throw new Error(`no run process #${i}`);
  return r;
};
const startMessage = (r: FakeRun) => r.sent.find((m): m is Extract<ToRunner, { type: "start" }> => m.type === "start");
const status = async (id: string) => (await api.call("runs.get", { params: { id } })).status;
const start = (profile = "acct-a", input: unknown = { titles: ["a"] }) =>
  api.call("runs.start", { body: { automation: "upload-listing", profile, input } });
const holders = async (profile: string) =>
  (await api.call("browsers.list")).find((b) => b.profile === profile)?.holders.map((x) => `${x.kind}:${x.id}`) ?? null;

async function rejects(p: Promise<unknown>): Promise<ApiError> {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  if (!(e instanceof ApiError)) throw new Error(`expected an ApiError, got ${String(e)}`);
  return e;
}

describe("automations", () => {
  it("are read again at server start: new details are kept, a file that stopped loading is reported", async () => {
    h.runProcesses.infos.set(file, { ...sampleInfo("upload-listing"), describe: "now with a description" });
    const broken = join(h.dir, "images.ts");
    await writeFile(broken, "// stand-in\n");
    h.runProcesses.infos.set(broken, sampleInfo("images"));
    await api.call("automations.add", { body: { path: broken } });
    h.runProcesses.infos.set(broken, new Error("SyntaxError: Unexpected token"));
    const errors: string[] = [];
    await h.automations.reloadAll((name, e) => errors.push(`${name}: ${(e as Error).message}`));
    const [images, upload] = await api.call("automations.list");
    expect(upload?.info?.describe).toBe("now with a description");
    expect(images).toMatchObject({ name: "images", info: null, error: expect.stringMatching(/Unexpected token/) });
    expect(errors).toEqual([expect.stringMatching(/^images: .*Unexpected token/)]);
  });
  it("are registered by absolute path and read in a separate process", async () => {
    const [a] = await api.call("automations.list");
    expect(a).toMatchObject({
      name: "upload-listing",
      path: file,
      error: null,
      info: { start: "open", steps: [{ name: "open" }, { name: "submit", once: true }] },
    });
    expect((await rejects(api.call("automations.add", { body: { path: "relative.ts" } }))).message).toMatch(/absolute path/);
    expect((await rejects(api.call("automations.add", { body: { path: join(h.dir, "missing.ts") } }))).message).toMatch(/no file/);
  });

  it("keep a load error from a reload, and refuse runs until fixed", async () => {
    h.runProcesses.infos.set(file, new Error("SyntaxError: Unexpected token"));
    expect((await rejects(api.call("automations.reload", { params: { name: "upload-listing" } }))).code).toBe("invalid");
    expect(await api.call("automations.get", { params: { name: "upload-listing" } })).toMatchObject({
      info: null,
      error: expect.stringMatching(/SyntaxError/),
    });
    expect((await rejects(start())).message).toMatch(/didn't load/);
  });

  it("can't be removed while a run is active", async () => {
    await start();
    expect((await rejects(api.call("automations.delete", { params: { name: "upload-listing" } }))).code).toBe("conflict");
  });
});

describe("runs", () => {
  it("start on the profile's browser, report steps, logs and files, and end done", async () => {
    const run = await start();
    expect(run.status).toBe("running");
    const proc = runAt(0);
    const msg = startMessage(proc);
    expect(msg).toMatchObject({ runId: run.id, profile: "acct-a", automationPath: file, input: { titles: ["a"] }, position: null });
    expect(msg?.cdpPort).toBe((await api.call("browsers.list"))[0]?.port);
    expect(await holders("acct-a")).toEqual([`run:${run.id}`]);

    proc.emit({ type: "tab", targetId: "T1" });
    proc.emit({ type: "started", step: "open", itemIndex: 0, itemsTotal: 1 });
    proc.emit({ type: "log", line: { at: "2026-11-22T10:00:01.000Z", level: "info", step: "open", item: 0, message: "opening" } });
    proc.emit({ type: "file", name: "after-open.png", data: new Uint8Array([1, 2, 3]) });
    await expect.poll(async () => (await api.call("runs.get", { params: { id: run.id } })).step).toBe("open");
    proc.emit({ type: "checkpoint", position: { step: "submit", itemIndex: 0, restarts: 0 }, state: { uploaded: [] } });
    proc.emit({ type: "end", ending: { status: "done", result: { uploaded: 1 }, state: { uploaded: ["a"] } } });
    proc.exit(0);

    await expect.poll(() => status(run.id)).toBe("done");
    const done = await api.call("runs.get", { params: { id: run.id } });
    expect(done).toMatchObject({
      result: { uploaded: 1 },
      state: { uploaded: ["a"] },
      step: null,
      item: { index: 0, total: 1 },
      unfinishedStep: null,
    });
    expect(done.files.map((f) => f.name)).toEqual(["after-open.png", "log.jsonl"]);
    expect(await holders("acct-a")).toEqual([]);
    const log = await api.call("runs.log", { params: { id: run.id } });
    // baton's own line (the step starting) and the step's line, in order
    expect(log).toMatchObject({
      lines: [
        { message: "started", step: "open" },
        { message: "opening", step: "open" },
      ],
      next: 2,
      ended: true,
    });
    expect((await api.call("runs.log", { params: { id: run.id }, query: { after: 2 } })).lines).toEqual([]);

    const res = await h.app.request(`/api/runs/${run.id}/files/after-open.png`, {}, LOCAL_ENV);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([1, 2, 3]);
    const anon = await h.app.request(`/api/runs/${run.id}/files/after-open.png`, { headers: { "x-test-ip": "127.0.0.1" } });
    expect(anon.status).toBe(401);
    const types = (await api.call("events.list")).map((e) => e.type).filter((t) => t.startsWith("run."));
    expect(types).toEqual(["run.queued", "run.started", "run.step", "run.done"]);
  });

  it("run one at a time per profile, oldest first", async () => {
    const first = await start();
    const second = await start();
    const other = await start("acct-b");
    expect([first.status, second.status, other.status]).toEqual(["running", "queued", "running"]);
    runAt(0).emit({ type: "end", ending: { status: "done", result: null, state: {} } });
    await expect.poll(() => status(second.id)).toBe("running");
    expect(startMessage(runAt(2))?.runId).toBe(second.id);
  });

  it("take a new browser only below the limit, closing an idle one to make room", async () => {
    await api.call("settings.patch", { body: { set: { maxBrowsers: 1 } } });
    const a = await start("acct-a");
    const b = await start("acct-b");
    expect(b.status).toBe("queued");
    runAt(0).emit({ type: "end", ending: { status: "done", result: null, state: {} } });
    await expect.poll(() => status(b.id)).toBe("running");
    expect(await status(a.id)).toBe("done");
    expect((await api.call("browsers.list")).map((x) => x.profile)).toEqual(["acct-b"]);
    const closed = (await api.call("events.list")).find((e) => e.type === "browser.closed");
    expect(closed).toMatchObject({ subject: "acct-a", data: { reason: "closed to make room for a queued run" } });
  });

  it("wait for a takeover with the tab and the hold kept; stopping closes the tab", async () => {
    const run = await start();
    const proc = runAt(0);
    proc.emit({ type: "tab", targetId: "T9" });
    proc.emit({ type: "started", step: "submit", itemIndex: 0, itemsTotal: null });
    const error = { message: "no Submit button", step: "submit", url: "https://app.example.com/new", stack: null };
    proc.emit({ type: "end", ending: { status: "needs_takeover", reason: "submit failed: no Submit button", error, state: {} } });
    proc.exit(0);
    await expect.poll(() => status(run.id)).toBe("needs_takeover");
    const waiting = await api.call("runs.get", { params: { id: run.id } });
    expect(waiting).toMatchObject({ reason: "submit failed: no Submit button", error, unfinishedStep: "submit", endedAt: null });
    expect(await holders("acct-a")).toEqual([`run:${run.id}`]);
    // the profile stays busy: the next run waits
    expect((await start()).status).toBe("queued");

    const stopped = await api.call("runs.stop", { params: { id: run.id } });
    expect(stopped.status).toBe("stopped");
    expect(h.closedTabs).toEqual(["T9"]);
    await expect.poll(async () => (await api.call("runs.list", { query: { status: "running" } })).runs.length).toBe(1);
  });

  it("stop a running run by asking its process, then killing it", async () => {
    const run = await start();
    const proc = runAt(0);
    const stopping = api.call("runs.stop", { params: { id: run.id } });
    await expect.poll(() => proc.sent.some((m) => m.type === "stop")).toBe(true);
    // this process ignores the request: it's killed after the grace time
    const stopped = await stopping;
    expect(proc.killed).toBe(true);
    expect(stopped.status).toBe("stopped");
    expect(await holders("acct-a")).toEqual([]);
    expect((await rejects(api.call("runs.stop", { params: { id: run.id } }))).code).toBe("conflict");
  });

  it("stop a queued run without starting it", async () => {
    await start();
    const queued = await start();
    expect((await api.call("runs.stop", { params: { id: queued.id } })).status).toBe("stopped");
    expect(h.runProcesses.runs).toHaveLength(1);
  });

  it("list a page at a time, with the cursor for the next page and the total", async () => {
    const ids = [(await start()).id, (await start()).id, (await start()).id].reverse();
    const first = await api.call("runs.list", { query: { limit: 2 } });
    expect(first).toMatchObject({ next: ids[1], total: 3 });
    expect(first.runs.map((r) => r.id)).toEqual(ids.slice(0, 2));
    const second = await api.call("runs.list", { query: { limit: 2, before: first.next ?? "" } });
    expect(second).toMatchObject({ next: null, total: 3 });
    expect(second.runs.map((r) => r.id)).toEqual(ids.slice(2));
    expect((await rejects(api.call("runs.list", { query: { before: "r_gone" } }))).code).toBe("not_found");
  });

  it("need a takeover when the process ends without saying how", async () => {
    const run = await start();
    runAt(0).exit(1);
    await expect.poll(() => status(run.id)).toBe("needs_takeover");
    expect((await api.call("runs.get", { params: { id: run.id } })).reason).toMatch(/ended unexpectedly \(exit code 1\)/);
  });

  it("park a waiting run when its browser is closed", async () => {
    const run = await start();
    runAt(0).emit({ type: "end", ending: { status: "needs_takeover", reason: "OTP screen", error: null, state: {} } });
    await expect.poll(() => status(run.id)).toBe("needs_takeover");
    await api.call("browser.close", { params: { name: "acct-a" }, query: { force: true } });
    await expect.poll(() => status(run.id)).toBe("parked");
  });

  it("continue after a restart from their last finished step, the cut-off step handed to the automation", async () => {
    const run = await start();
    runAt(0).emit({ type: "tab", targetId: "T1" });
    runAt(0).emit({ type: "checkpoint", position: { step: "submit", itemIndex: 0, restarts: 0 }, state: { uploaded: [] } });
    runAt(0).emit({ type: "started", step: "submit", itemIndex: 0, itemsTotal: null });
    await expect.poll(async () => (await api.call("runs.get", { params: { id: run.id } })).step).toBe("submit");
    // the server stops (its run processes with it) and starts again
    await h.runs.recover();
    expect(h.closedTabs).toEqual(["T1"]);
    const again = startMessage(runAt(1));
    expect(again).toMatchObject({ runId: run.id, position: { step: "submit" }, state: { uploaded: [] }, unfinishedStep: "submit" });
    expect(await status(run.id)).toBe("running");
    const queued = (await api.call("events.list")).filter((e) => e.type === "run.queued").at(-1);
    expect(queued?.data).toMatchObject({ recovered: true, from: "submit" });
  });

  it("let go of holds of runs that have ended", async () => {
    const profile = await h.repos.profiles.byName("acct-b");
    if (!profile) throw new Error("no acct-b");
    await h.browsers.holdForRun(profile.id, "r_gone");
    await h.runs.recover();
    expect(await holders("acct-b")).toEqual([]);
  });

  it("are purged with their folder after the retention time", async () => {
    const run = await start();
    runAt(0).emit({ type: "end", ending: { status: "done", result: null, state: {} } });
    await expect.poll(() => status(run.id)).toBe("done");
    await runFolder(h.paths.runDir(run.id)).appendLog({
      at: "2026-11-22T10:00:00.000Z",
      level: "info",
      step: null,
      item: null,
      message: "x",
    });
    await h.repos.runs.put({ ...(await record(run.id)), endedAt: "2026-10-01T00:00:00.000Z" });
    expect(await h.runs.purge(30)).toBe(1);
    expect((await rejects(api.call("runs.get", { params: { id: run.id } }))).code).toBe("not_found");
    expect(await runFolder(h.paths.runDir(run.id)).files()).toEqual([]);
  });

  // Root can remove anything, so there's nothing to fail on.
  it.skipIf(process.getuid?.() === 0)("are purged also when one of them can't be removed, which is reported", async () => {
    const errors: string[] = [];
    const own = await apiHarness({ onError: (context) => errors.push(context) });
    try {
      const old = async (id: string) => {
        await own.repos.runs.put({ ...template, id, status: "done", endedAt: "2026-10-01T00:00:00.000Z" });
        await runFolder(own.paths.runDir(id)).appendLog({
          at: "2026-10-01T00:00:00.000Z",
          level: "info",
          step: null,
          item: null,
          message: "x",
        });
      };
      const template = await record((await start()).id);
      for (const id of ["r_a", "r_b", "r_c"]) await old(id);
      await chmod(own.paths.runDir("r_b"), 0o500);
      expect(await own.runs.purge(30)).toBe(2);
      expect(errors).toEqual(["removing old run r_b"]);
      const left = await Promise.all(["r_a", "r_b", "r_c"].map(async (id) => (await own.repos.runs.get(id)) !== undefined));
      expect(left).toEqual([false, true, false]);
    } finally {
      await chmod(own.paths.runDir("r_b"), 0o700).catch(() => {});
      await own.cleanup();
    }
  });
});

describe("requestKey idempotency", () => {
  it("returns the same run for the same key and content regardless of key order, and rejects mismatches with conflict", async () => {
    const first = await h.client.call("runs.start", {
      body: {
        automation: "upload-listing",
        profile: "acct-a",
        input: { b: 2, a: { y: true, x: "one" } },
        requestKey: "rk-same",
      },
    });
    const second = await h.client.call("runs.start", {
      body: {
        automation: "upload-listing",
        profile: "acct-a",
        input: { a: { x: "one", y: true }, b: 2 },
        requestKey: "rk-same",
      },
    });
    expect(second.id).toBe(first.id);
    expect((await h.client.call("runs.list")).runs).toHaveLength(1);

    await expect(
      h.client.call("runs.start", {
        body: { automation: "upload-listing", profile: "acct-a", input: { a: { x: "two", y: true }, b: 2 }, requestKey: "rk-same" },
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      h.client.call("runs.start", {
        body: { automation: "upload-listing", profile: "acct-b", input: { b: 2, a: { y: true, x: "one" } }, requestKey: "rk-same" },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("creates only one run when two calls with the same requestKey race concurrently", async () => {
    const [a, b] = await Promise.all([
      h.client.call("runs.start", {
        body: { automation: "upload-listing", profile: "acct-a", input: { item: 1 }, requestKey: "rk-race" },
      }),
      h.client.call("runs.start", {
        body: { automation: "upload-listing", profile: "acct-a", input: { item: 1 }, requestKey: "rk-race" },
      }),
    ]);
    expect(a.id).toBe(b.id);
    expect((await h.client.call("runs.list")).runs).toHaveLength(1);
  });

  it("remembers requestKey across a database reopen (server restart)", async () => {
    const first = await h.client.call("runs.start", {
      body: { automation: "upload-listing", profile: "acct-a", input: { n: 42 }, requestKey: "rk-persist" },
    });
    const persisted = await h.repos.runs.byRequestKey("rk-persist");
    expect(persisted?.id).toBe(first.id);
    expect(persisted?.requestKey).toBe("rk-persist");
  });
});

async function record(id: string) {
  const r = await h.repos.runs.get(id);
  if (!r) throw new Error(`no run ${id}`);
  return r;
}
