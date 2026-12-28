import { type ProcessTable, procTable } from "../os/process-table.ts";
import { type AppliedProxy, RESOLVER_RULES_START } from "./proxy.ts";

/** What the browser manager needs from the operating system. A fake stands in for it in tests. */
export type ProcessControl = {
  isAlive: (pid: number) => Promise<boolean>;
  /** True when `pid` is the baton Chrome of `profileDir` listening on `port` (guards against reused pids). */
  isOurBrowser: (pid: number, port: number, profileDir: string) => Promise<boolean>;
  /**
   * The proxy this browser was started with, read from its command line; null when it goes out directly. `fromBaton`:
   * Baton put it there, not the browser command by itself.
   */
  proxyOf: (pid: number) => Promise<(AppliedProxy & { fromBaton: boolean }) | null>;
  /** Main Chrome processes started for profiles under this baton's profiles folder. */
  listOurBrowsers: () => Promise<{ pid: number; profileDir: string }[]>;
  /** Ends the process group: SIGTERM, then SIGKILL after `graceMs`. */
  killGroup: (pid: number, graceMs?: number) => Promise<void>;
};

/**
 * Every value of `--flag=value` in a command line, in order. Chrome rewrites its own command line as one
 * space-separated string, so a value ends at a NUL, at " --" (the next flag), or at the end.
 */
function argValues(cmdline: string, flag: string): string[] {
  const found = cmdline.matchAll(new RegExp(`(?:^|[\\0 ])${flag.replace(/[-]/g, "\\-")}=`, "g"));
  return [...found].map((m) => {
    const rest = cmdline.slice(m.index + m[0].length);
    const end = rest.search(/\0| --/);
    return end < 0 ? rest.trimEnd() : rest.slice(0, end);
  });
}

/** The first value of `--flag=value` in a command line. */
export const argValue = (cmdline: string, flag: string): string | undefined => argValues(cmdline, flag)[0];

/** Process control through a ProcessTable and signals (Linux). */
export function procProcesses(profilesDir: string, table: ProcessTable = procTable): ProcessControl {
  const prefix = `${profilesDir.replace(/\/+$/, "")}/`;
  const isAlive = async (pid: number): Promise<boolean> => (await table.startedAt(pid)) !== undefined;

  return {
    isAlive,
    async isOurBrowser(pid, port, profileDir) {
      const cmdline = await table.cmdline(pid);
      return argValue(cmdline, "--user-data-dir") === profileDir && argValue(cmdline, "--remote-debugging-port") === String(port);
    },
    async proxyOf(pid) {
      const cmdline = await table.cmdline(pid);
      // Of a flag given twice, Chrome goes by the last one.
      const server = argValues(cmdline, "--proxy-server").at(-1);
      if (!server) return null;
      // Any of them: the browser command may put rules of its own in front of Baton's.
      const fromBaton = argValues(cmdline, "--host-resolver-rules").some((rules) => rules.startsWith(RESOLVER_RULES_START));
      return { server, bypass: argValues(cmdline, "--proxy-bypass-list").at(-1) ?? "", fromBaton };
    },
    async listOurBrowsers() {
      const found: { pid: number; profileDir: string }[] = [];
      for (const pid of await table.pids().catch(() => [])) {
        const cmdline = await table.cmdline(pid);
        const dir = argValue(cmdline, "--user-data-dir");
        // Chrome's helper processes carry --type=…; only the main process has the debugging port.
        if (!dir?.startsWith(prefix) || argValue(cmdline, "--type") || !argValue(cmdline, "--remote-debugging-port")) continue;
        found.push({ pid, profileDir: dir });
      }
      return found;
    },
    async killGroup(pid, graceMs = 10_000) {
      // pid 0 or 1 as a group would be our own group or every process: never signal those.
      if (!Number.isInteger(pid) || pid <= 1) throw new Error(`refusing to kill process group ${pid}`);
      const signal = (s: NodeJS.Signals) => {
        try {
          process.kill(-pid, s); // the whole group: Chrome was started as a group leader (detached)
        } catch {
          try {
            process.kill(pid, s);
          } catch {
            // already gone
          }
        }
      };
      signal("SIGTERM");
      const until = Date.now() + graceMs;
      while (Date.now() < until && (await isAlive(pid))) await new Promise((r) => setTimeout(r, 100));
      if (await isAlive(pid)) signal("SIGKILL");
    },
  };
}
