import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { homePaths } from "../config/home.ts";
import { openStore } from "../store/db.ts";
import { createRepos } from "../store/repos/index.ts";
import { ensureWatchdog, stopWatchdogs, WATCHDOG_MAIN } from "./watchdog.ts";

const IDLE = "setInterval(() => {}, 1000);";

let dir: string;
let home: string;
let children: ChildProcess[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "baton-watchdog-"));
  home = join(dir, "the home");
  children = [];
  await mkdir(home);
  await mkdir(join(dir, "dist"));
  await writeFile(join(dir, "dist", "watchdog.js"), IDLE); // stands for an installed release's watchdog
});
afterEach(async () => {
  for (const child of children) child.kill("SIGKILL");
  await stopWatchdogs(home);
  await rm(dir, { recursive: true, force: true });
});

/** Starts a node process and waits until /proc shows its command line. */
async function start(args: string[], cwd = dir) {
  const child = spawn(process.execPath, args, { cwd, stdio: "ignore" });
  children.push(child);
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  await expect.poll(() => readFile(`/proc/${child.pid}/cmdline`, "utf8")).toContain(args.at(-1));
  return { child, exited, running: () => child.exitCode === null && child.signalCode === null };
}
const release = (forHome: string) => start([join(dir, "dist", "watchdog.js"), forHome]);

describe("stopping the watchdog before an upgrade", () => {
  it("stops every watchdog of this home, a checkout's and a release's, and waits", async () => {
    const link = join(dir, "link");
    await symlink(home, link);
    const found = [
      await release(home),
      await release(link),
      await release(relative(dir, home)),
      await start(["dist/watchdog.js", `${home}/`]),
    ];
    expect(await stopWatchdogs(home)).toBe(found.length);
    for (const watchdog of found) await watchdog.exited;
    expect(await stopWatchdogs(home)).toBe(0);
  });

  it("stops a real watchdog", async () => {
    await withBrowserRecord();
    const real = await start([WATCHDOG_MAIN, home]);
    expect(await stopWatchdogs(home)).toBe(1);
    await real.exited;
  });

  it("leaves other homes' watchdogs and unrelated processes alone, whatever watchdog.pid says", async () => {
    const elsewhere = await release(join(dir, "other home"));
    const unrelated = await start(["-e", IDLE, join(dir, "dist", "watchdog.js"), home]);
    await writeFile(homePaths(home).watchdogPid, String(unrelated.child.pid));
    const signalled: number[] = [];
    expect(await stopWatchdogs(home, { signal: (pid) => signalled.push(pid) })).toBe(0);
    expect(signalled).toEqual([]);
    expect([elsewhere.running(), unrelated.running()]).toEqual([true, true]);
  });

  it("leaves alone a command line with anything more than node, the script and the home", async () => {
    const script = join(dir, "dist", "watchdog.js");
    await writeFile(join(dir, "app.js"), IDLE);
    await writeFile(join(home, "index.js"), IDLE); // so that `node --import x <home> …` runs
    const others = [
      await start(["--no-warnings", script, home]),
      await start([script, home, "--flag"]),
      // The script here is app.js; the watchdog is only what it imports.
      await start(["--import", script, home, join(dir, "app.js")]),
    ];
    expect(await stopWatchdogs(home, { signal: () => {}, graceMs: 100 })).toBe(0);
    expect(others.map((o) => o.running())).toEqual([true, true, true]);
  });

  it("kills one that ignores SIGTERM", async () => {
    await writeFile(join(dir, "dist", "watchdog.js"), `process.on("SIGTERM", () => {}); ${IDLE}`);
    const stubborn = await release(home);
    await new Promise((r) => setTimeout(r, 500)); // until the handler is there
    expect(await stopWatchdogs(home, { graceMs: 500 })).toBe(1);
    await stubborn.exited;
    expect(stubborn.child.signalCode).toBe("SIGKILL");
  });

  it("doesn't take one for gone because its command line changed, as an exiting process's does", async () => {
    await writeFile(join(dir, "dist", "watchdog.js"), `process.on("SIGTERM", () => { process.title = "exiting"; }); ${IDLE}`);
    const slow = await release(home);
    await new Promise((r) => setTimeout(r, 500)); // until the handler is there
    expect(await stopWatchdogs(home, { graceMs: 500 })).toBe(1);
    await expect.poll(slow.running).toBe(false);
  });

  it("fails, saying why, when it can't be stopped", async () => {
    const watchdog = await release(home);
    const signal = () => {
      throw new Error("kill EPERM");
    };
    await expect(stopWatchdogs(home, { graceMs: 100, signal })).rejects.toThrow(/could not stop.*EPERM/);
    expect(watchdog.running()).toBe(true);
  });
});

/** A database with a browser whose lease is far off, so a watchdog keeps running. */
async function withBrowserRecord() {
  const store = await openStore(homePaths(home).db);
  const repos = createRepos(store.db);
  const at = "2099-01-01T00:00:00.000Z";
  await repos.groups.create({ id: "g", name: "team", createdAt: at, settings: {} });
  await repos.profiles.create({ id: "a", name: "acct-a", groupId: "g", createdAt: at, settings: {} });
  await repos.browsers.put({
    profileId: "a",
    state: "open",
    pid: null,
    port: null,
    display: 99,
    openedAt: at,
    overLimit: false,
    holders: [],
    idleSince: null,
    leaseUntil: at,
    missedPings: 0,
  });
  await store.close();
}

describe("the watchdog process", () => {
  /** Runs the watchdog until it exits. */
  async function run() {
    const child = spawn(process.execPath, [WATCHDOG_MAIN, home], { stdio: ["ignore", "ignore", "pipe"] });
    children.push(child);
    let stderr = "";
    child.stderr?.on("data", (d) => (stderr += d));
    const code = await new Promise((resolve) => child.once("close", resolve));
    return { code, stderr };
  }
  const sql = (statement: string) => {
    const db = new DatabaseSync(homePaths(home).db);
    try {
      return db.prepare(statement).all();
    } finally {
      db.close();
    }
  };

  it("exits without upgrading a database that has pending migrations", async () => {
    await withBrowserRecord();
    sql("DELETE FROM kysely_migration WHERE name = '0008_request_key'");
    const before = sql("SELECT name FROM kysely_migration");
    const { code, stderr } = await run();
    expect(code).not.toBe(0);
    expect(stderr).toContain("isn't upgraded yet");
    expect(sql("SELECT name FROM kysely_migration")).toEqual(before);
  });

  it("exits when the database is from a newer version", async () => {
    await withBrowserRecord();
    sql("INSERT INTO kysely_migration VALUES ('9999_later', 'x')");
    const { code, stderr } = await run();
    expect(code).not.toBe(0);
    expect(stderr).toContain("newer baton");
  });

  it("leaves watchdog.pid alone when it can't run", async () => {
    await withBrowserRecord();
    sql("INSERT INTO kysely_migration VALUES ('9999_later', 'x')");
    await writeFile(homePaths(home).watchdogPid, "12345");
    expect((await run()).code).not.toBe(0);
    expect(await readFile(homePaths(home).watchdogPid, "utf8")).toBe("12345");
  });

  it("is started when watchdog.pid names another home's watchdog", async () => {
    await withBrowserRecord();
    const other = join(dir, "other");
    await mkdir(other);
    const elsewhere = await start([WATCHDOG_MAIN, other]);
    const paths = homePaths(home);
    await writeFile(paths.watchdogPid, String(elsewhere.child.pid));
    await ensureWatchdog(paths);
    await expect.poll(async () => Number(await readFile(paths.watchdogPid, "utf8"))).not.toBe(elsewhere.child.pid);
  });
});
