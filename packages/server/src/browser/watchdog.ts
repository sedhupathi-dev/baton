import { spawn } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Clock } from "../clock.ts";
import type { HomePaths } from "../config/home.ts";
import type { EventBus } from "../events/bus.ts";
import { type ProcessTable, procTable } from "../os/process-table.ts";
import type { Repos } from "../store/repos/index.ts";
import type { ProcessControl } from "./processes.ts";
import type { ProfileFiles } from "./profile-files.ts";

export type WatchdogDeps = {
  repos: Pick<Repos, "browsers" | "profiles">;
  processes: ProcessControl;
  profileFiles: ProfileFiles;
  events: EventBus;
  clock: Clock;
  paths: Pick<HomePaths, "profileDir">;
};

/**
 * One watchdog pass: closes the browsers whose lease ran out (the server stopped renewing it, so it's gone).
 * Returns how many browsers are still recorded; the watchdog exits when none are left.
 */
export async function watchdogPass({ repos, processes, profileFiles, events, clock, paths }: WatchdogDeps): Promise<number> {
  for (const record of await repos.browsers.expired(clock.now().toISOString())) {
    const dir = paths.profileDir(record.profileId);
    if (record.pid !== null && record.port !== null && (await processes.isOurBrowser(record.pid, record.port, dir))) {
      await processes.killGroup(record.pid);
    }
    await profileFiles.cleanStale(dir);
    await repos.browsers.delete(record.profileId);
    const name = (await repos.profiles.byId(record.profileId))?.name ?? record.profileId;
    await events.emit("browser.orphan_killed", name, { pid: record.pid, reason: "the server stopped renewing its lease" });
  }
  return (await repos.browsers.list()).length;
}

export const WATCHDOG_MAIN = fileURLToPath(new URL("./watchdog-main.ts", import.meta.url));

const real = (path: string) => realpath(path).catch(() => resolve(path));

/**
 * True when `pid` is a baton watchdog of this home, of any version: `node …/watchdog-main.ts <home>` (a checkout) or
 * `node …/dist/watchdog.js <home>` (an installed release). Exactly that: baton starts it with no options, and
 * anything else on the command line may mean another program that merely mentions these.
 */
async function isWatchdogOf(pid: number, home: string, table: ProcessTable): Promise<boolean> {
  const [node, script, arg, ...more] = await table.argv(pid);
  if (!basename(node ?? "").startsWith("node") || script === undefined || arg === undefined || more.length > 0) return false;
  const cwd = await table.cwd(pid);
  const absolute = (path: string) => (isAbsolute(path) ? path : cwd === null ? null : resolve(cwd, path));
  const program = absolute(script);
  if (!program?.endsWith("/watchdog-main.ts") && !program?.endsWith("/dist/watchdog.js")) return false;
  const theirs = absolute(arg);
  return theirs !== null && (await real(theirs)) === (await real(home));
}

export type StopOptions = {
  /** How long to wait after SIGTERM, and again after SIGKILL. */
  graceMs?: number;
  signal?: (pid: number, signal: NodeJS.Signals) => void;
  table?: ProcessTable;
};

async function stopOne(pid: number, started: string, home: string, options: StopOptions): Promise<void> {
  const { graceMs = 5000, signal = process.kill, table = procTable } = options;
  // Not by the command line: an exiting process loses it while it still has its files open.
  const gone = async () => (await table.startedAt(pid)) !== started;
  let failure = "it's still running";
  for (const name of ["SIGTERM", "SIGKILL"] as const) {
    if (await gone()) return;
    try {
      signal(pid, name);
    } catch (e) {
      failure = (e as Error).message;
    }
    const until = Date.now() + graceMs;
    while (Date.now() < until && !(await gone())) await new Promise((r) => setTimeout(r, 50));
  }
  if (!(await gone())) throw new Error(`could not stop the watchdog of ${home} (process ${pid}): ${failure}`);
}

/**
 * Stops every watchdog of this home and waits until they're gone; returns how many there were. It looks at all
 * processes, not just watchdog.pid: after an update, an older watchdog can be running beside the newer one that
 * the file names. Nothing else is ever signalled, and browsers aren't touched.
 */
export async function stopWatchdogs(home: string, options: StopOptions = {}): Promise<number> {
  const { table = procTable } = options;
  let stopped = 0;
  for (const pid of await table.pids()) {
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
    const started = await table.startedAt(pid); // before identifying it, so it's the same process we signal
    if (started === undefined || !(await isWatchdogOf(pid, home, table))) continue;
    await stopOne(pid, started, home, { ...options, table });
    stopped++;
  }
  return stopped;
}

async function watchdogRunning({ home, watchdogPid }: Pick<HomePaths, "home" | "watchdogPid">, table: ProcessTable): Promise<boolean> {
  const pid = Number((await readFile(watchdogPid, "utf8").catch(() => "")).trim());
  if (!Number.isInteger(pid) || pid <= 0) return false;
  return (await table.cmdline(pid)).includes(WATCHDOG_MAIN) && (await isWatchdogOf(pid, home, table));
}

/** Starts the watchdog for this BATON_HOME unless one is running. It's detached, so it outlives the server. */
export async function ensureWatchdog(
  paths: Pick<HomePaths, "home" | "watchdogPid">,
  { table = procTable }: { table?: ProcessTable } = {},
): Promise<void> {
  if (await watchdogRunning(paths, table)) return;
  spawn(process.execPath, [WATCHDOG_MAIN, paths.home], { detached: true, stdio: "ignore" }).unref();
}
