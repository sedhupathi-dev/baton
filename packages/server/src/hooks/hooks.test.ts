import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eventBus } from "../events/bus.ts";
import { openStore } from "../store/db.ts";
import { createRepos, type Repos, type RunRecord } from "../store/repos/index.ts";
import { sampleInfo } from "../testing/fake-runs.ts";
import { hookRunner } from "./runner.ts";

let dir: string;
let repos: Repos;
let close: () => Promise<void>;
const clock = { now: () => new Date("2026-11-22T10:00:00.000Z") };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "baton-hooks-"));
  const store = await openStore(":memory:");
  repos = createRepos(store.db);
  close = () => store.close();
});
afterEach(async () => {
  await close();
  await rm(dir, { recursive: true, force: true });
});

const runDir = (id: string) => join(dir, "runs", id);

function run(over: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "r_1",
    automation: "upload-listing",
    automationPath: join(dir, "upload-listing.ts"),
    profileId: "p1",
    profile: "acct-a",
    status: "needs_takeover",
    input: {},
    state: null,
    position: null,
    currentStep: null,
    itemIndex: null,
    itemsTotal: null,
    reason: null,
    error: null,
    result: null,
    targetId: null,
    createdAt: "2026-11-22T10:00:00.000Z",
    startedAt: null,
    endedAt: null,
    controller: null,
    waitingSince: null,
    controlRequest: null,
    hooks: null,
    priority: 0,
    notBefore: null,
    sites: [],
    pace: "normal",
    handoverAtEnd: false,
    atEnd: false,
    requestKey: null,
    ...over,
  };
}

/** Waits until `file` exists and matches. */
async function fileMatching(file: string, re: RegExp): Promise<string> {
  let text = "";
  await expect
    .poll(async () => {
      text = await readFile(file, "utf8").catch(() => "");
      return re.test(text);
    })
    .toBe(true);
  return text;
}

describe("hooks", () => {
  it("runs a command with the event on stdin and baton's details in its environment", async () => {
    const events = eventBus(repos, clock);
    const out = join(dir, "out.txt");
    await repos.hooks.add({
      id: "h1",
      spec: { on: ["run.needs_takeover"], command: `cat > ${out}; echo "$BATON_EVENT $BATON_RUN_ID $BATON_HOME" >> ${out}` },
      createdAt: "x",
    });
    await repos.runs.put(run());
    const hooks = hookRunner({ repos, events, home: dir, runDir, onError: (c, e) => console.error(c, e) });
    await events.emit("run.done", "r_1"); // not followed
    await events.emit("run.needs_takeover", "r_1", { reason: "OTP screen" });
    const text = await fileMatching(out, /run\.needs_takeover r_1 /);
    expect(JSON.parse(text.split("\n")[0] ?? "")).toMatchObject({
      type: "run.needs_takeover",
      subject: "r_1",
      data: { reason: "OTP screen" },
    });
    expect(text).toContain(`run.needs_takeover r_1 ${dir}`);
    await fileMatching(join(runDir("r_1"), "hooks.log"), /\[global run\.needs_takeover\] ended \(exit code 0\)/);
    await hooks.stop();
  });

  it("does not crash when a command ignores its input", async () => {
    const events = eventBus(repos, clock);
    const errors: unknown[] = [];
    const onUncaught = (e: unknown) => errors.push(e);
    process.on("uncaughtException", onUncaught);
    await repos.hooks.add({
      id: "h1",
      // The short delay makes the write fail after the runner's other work is done, so the unhandled error shows up every time.
      spec: { on: ["run.needs_takeover"], command: "sleep 0.2; exit 0" },
      createdAt: "x",
    });
    await repos.runs.put(run());
    const hooks = hookRunner({ repos, events, home: dir, runDir, onError: (c, e) => errors.push([c, e]) });
    try {
      await events.emit("run.needs_takeover", "r_1", { reason: "x".repeat(1_000_000) });
      await fileMatching(join(runDir("r_1"), "hooks.log"), /\[global run\.needs_takeover\] ended \(exit code 0\)/);
    } finally {
      process.off("uncaughtException", onUncaught);
      await hooks.stop();
    }
    expect(errors).toEqual([]);
  });

  it("runs the automation's hooks in its folder and the run's own, and only the run's with noDefaults", async () => {
    const events = eventBus(repos, clock);
    const info = { ...sampleInfo("upload-listing"), hooks: [{ on: ["run.done" as const], command: "pwd > from-automation.txt" }] };
    await repos.automations.put({
      name: "upload-listing",
      path: join(dir, "upload-listing.ts"),
      addedAt: "x",
      loadedAt: "x",
      info,
      error: null,
    });
    await repos.hooks.add({ id: "h1", spec: { on: ["run.done"], command: `echo global >> ${join(dir, "log.txt")}` }, createdAt: "x" });
    await repos.runs.put(
      run({ hooks: { list: [{ on: ["run.done"], command: `echo run >> ${join(dir, "log.txt")}` }], noDefaults: false } }),
    );
    const hooks = hookRunner({ repos, events, home: dir, runDir, onError: () => {} });
    await events.emit("run.done", "r_1");
    await fileMatching(join(dir, "from-automation.txt"), new RegExp(dir));
    const both = await fileMatching(join(dir, "log.txt"), /global[\s\S]*run|run[\s\S]*global/);
    expect(both.trim().split("\n").sort()).toEqual(["global", "run"]);

    await repos.runs.put(
      run({ id: "r_2", hooks: { list: [{ on: ["run.done"], command: `echo only >> ${join(dir, "only.txt")}` }], noDefaults: true } }),
    );
    await hooks.fire({ id: 99, at: "x", type: "run.done", subject: "r_2", data: {} });
    await fileMatching(join(dir, "only.txt"), /only/);
    expect((await readFile(join(dir, "log.txt"), "utf8")).trim().split("\n")).toHaveLength(2); // the global one didn't run again
    await hooks.stop();
  });

  it("posts webhooks, retrying failures", async () => {
    const events = eventBus(repos, clock);
    const posts: { url: string; body: unknown }[] = [];
    let answers = [500, 200];
    const fetch: typeof globalThis.fetch = async (url, init) => {
      posts.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(null, { status: answers.shift() ?? 200 });
    };
    await repos.hooks.add({ id: "h1", spec: { on: ["browser.closed"], webhook: "http://192.168.0.5:8080/baton" }, createdAt: "x" });
    const hooks = hookRunner({ repos, events, home: dir, runDir, fetch, sleep: async () => {}, onError: () => {} });
    await events.emit("browser.closed", "acct-a", { reason: "idle" });
    await expect.poll(() => posts.length).toBe(2);
    expect(posts[1]).toMatchObject({ url: "http://192.168.0.5:8080/baton", body: { type: "browser.closed", subject: "acct-a" } });
    const log = await fileMatching(join(dir, "hooks.log"), /: 200/);
    expect(log).toMatch(/failed: answered 500; retrying/);
    answers = [];
    await hooks.stop();
  });

  it.each(["is answering slowly", "is being tried again"])(
    "gives up a webhook that %s when it stops, and leaves nothing running",
    async (when) => {
      const events = eventBus(repos, clock);
      let posts = 0;
      const fetch: typeof globalThis.fetch = (_url, init) => {
        posts++;
        if (when === "is being tried again") return Promise.reject(new Error("connection refused"));
        return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
      };
      let sleeping = false;
      const sleep = () => {
        sleeping = true;
        return new Promise<void>(() => {});
      };
      await repos.hooks.add({ id: "h1", spec: { on: ["browser.closed"], webhook: "http://192.168.0.5:8080/baton" }, createdAt: "x" });
      const hooks = hookRunner({ repos, events, home: dir, runDir, fetch, sleep, onError: () => {} });
      await events.emit("browser.closed", "acct-a", { reason: "idle" });
      await expect.poll(() => posts === 1 && (when === "is answering slowly" || sleeping)).toBe(true);
      await hooks.stop();
      const log = await readFile(join(dir, "hooks.log"), "utf8"); // written before `stop` resolved
      expect(log).toMatch(/: not delivered, because baton stopped\n$/);
      expect(posts).toBe(1);
    },
  );

  it("uses the shell it was given", async () => {
    const events = eventBus(repos, clock);
    const out = join(dir, "shell-out.txt");
    const commands: string[] = [];
    await repos.hooks.add({
      id: "h1",
      spec: { on: ["browser.closed"], command: "custom payload" },
      createdAt: "x",
    });
    const hooks = hookRunner({
      repos,
      events,
      home: dir,
      runDir,
      shell: (command) => {
        commands.push(command);
        return {
          file: process.execPath,
          args: ["-e", "require('node:fs').writeFileSync(process.argv[1], process.argv[2])", out, command],
        };
      },
      onError: (c, e) => console.error(c, e),
    });
    await events.emit("browser.closed", "acct-a", { reason: "idle" });
    expect(await fileMatching(out, /custom payload/)).toBe("custom payload");
    expect(commands).toEqual(["custom payload"]);
    await hooks.stop();
  });
});
