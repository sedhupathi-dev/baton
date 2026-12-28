import type { Screen } from "../browser/display.ts";
import type { Launcher } from "../browser/launcher.ts";
import { type ProcessControl, procProcesses } from "../browser/processes.ts";
import type { ProcessTable } from "../os/process-table.ts";

/** A pretend operating system for tests: processes are map entries; launching "starts" one. */
export function fakeOs(profilesPrefix: string) {
  const procs = new Map<number, { dir: string; port: number; alive: boolean; args?: readonly string[] }>();
  const killed: number[] = [];
  const launches: { profileDir: string; windowSize: string; screen: Screen; extraArgs?: readonly string[] }[] = [];
  let nextPid = 1000;
  let failNext: string | null = null;
  const commandLines = procProcesses(profilesPrefix, {
    cmdline: async (pid: number) => (procs.get(pid)?.args ?? []).join("\0"),
  } as unknown as ProcessTable);
  const processes: ProcessControl = {
    isAlive: async (pid) => procs.get(pid)?.alive ?? false,
    isOurBrowser: async (pid, port, dir) => {
      const p = procs.get(pid);
      return !!p?.alive && p.port === port && p.dir === dir;
    },
    // Read from the arguments as from a real command line.
    proxyOf: (pid) => commandLines.proxyOf(pid),
    listOurBrowsers: async () =>
      [...procs].filter(([, p]) => p.alive && p.dir.startsWith(profilesPrefix)).map(([pid, p]) => ({ pid, profileDir: p.dir })),
    killGroup: async (pid) => {
      killed.push(pid);
      const p = procs.get(pid);
      if (p) p.alive = false;
    },
  };
  const launcher: Launcher = {
    async launch(r) {
      if (failNext !== null) {
        const message = failNext;
        failNext = null;
        throw new Error(message);
      }
      const extra = r.extraArgs ? { extraArgs: r.extraArgs } : {};
      launches.push({ profileDir: r.profileDir, windowSize: r.windowSize, screen: r.screen, ...extra });
      const pid = nextPid++;
      const port = 9000 + pid;
      procs.set(pid, { dir: r.profileDir, port, alive: true, args: r.extraArgs ?? [] });
      return { pid, port };
    },
  };
  return {
    procs,
    killed,
    launches,
    processes,
    launcher,
    failNextLaunch: (message: string) => {
      failNext = message;
    },
  };
}
