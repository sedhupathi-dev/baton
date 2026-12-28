import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eventBus } from "../events/bus.ts";
import type { ProcessTable } from "../os/process-table.ts";
import { openStore, type Store } from "../store/db.ts";
import { createRepos, type Repos } from "../store/repos/index.ts";
import { fakeOs } from "../testing/fake-os.ts";
import { stopWatchdogs, watchdogPass } from "./watchdog.ts";

let store: Store;
let repos: Repos;
const at = "2026-11-22T10:00:00.000Z";

beforeEach(async () => {
  store = await openStore(":memory:");
  repos = createRepos(store.db);
  await repos.groups.create({ id: "g", name: "team", createdAt: at, settings: {} });
  for (const id of ["a", "b"]) await repos.profiles.create({ id, name: `acct-${id}`, groupId: "g", createdAt: at, settings: {} });
});
afterEach(() => store.close());

describe("watchdogPass", () => {
  it("closes browsers whose lease ran out and keeps the rest", async () => {
    const os = fakeOs("/h/profiles/");
    os.procs.set(1, { dir: "/h/profiles/a", port: 11, alive: true });
    os.procs.set(2, { dir: "/h/profiles/b", port: 22, alive: true });
    const base = { state: "open" as const, display: 99, openedAt: at, overLimit: false, holders: [], idleSince: null, missedPings: 0 };
    await repos.browsers.put({ ...base, profileId: "a", pid: 1, port: 11, leaseUntil: "2026-11-22T10:05:00.000Z" });
    await repos.browsers.put({ ...base, profileId: "b", pid: 2, port: 22, leaseUntil: "2026-11-22T10:20:00.000Z" });
    const clock = { now: () => new Date("2026-11-22T10:10:00.000Z") };
    const cleaned: string[] = [];
    const left = await watchdogPass({
      repos,
      processes: os.processes,
      profileFiles: { prepare: async () => {}, cleanStale: async (d) => void cleaned.push(d), emptyDownloads: async () => {} },
      events: eventBus(repos, clock),
      clock,
      paths: { profileDir: (id) => `/h/profiles/${id}` },
    });
    expect(left).toBe(1);
    expect(os.killed).toEqual([1]);
    expect(cleaned).toEqual(["/h/profiles/a"]);
    expect((await repos.events.list())[0]).toMatchObject({ type: "browser.orphan_killed", subject: "acct-a" });
  });
});

describe("stopWatchdogs with a fake table", () => {
  it("does not signal a reused pid", async () => {
    let calls = 0;
    const table: ProcessTable = {
      pids: async () => [4242],
      cmdline: async () => "/usr/bin/node\0/opt/baton/dist/watchdog.js\0/srv/baton\0",
      argv: async () => ["/usr/bin/node", "/opt/baton/dist/watchdog.js", "/srv/baton"],
      cwd: async () => "/srv/baton",
      // First check sees the watchdog; by the time stopOne checks before signalling, another process reused the pid.
      startedAt: async () => (++calls === 1 ? "100" : "200"),
    };
    const signalled: [number, NodeJS.Signals][] = [];
    await stopWatchdogs("/srv/baton", {
      table,
      signal: (pid, sig) => void signalled.push([pid, sig]),
      graceMs: 50,
    });
    expect(signalled).toEqual([]);
  });
});
