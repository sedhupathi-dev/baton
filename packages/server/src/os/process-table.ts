import { readdir, readFile, readlink } from "node:fs/promises";

/** Read-only view of running processes. Linux reads `/proc`; tests can pass a fake. */
export type ProcessTable = {
  pids(): Promise<number[]>;
  /** Raw command line; "" when the process is gone. */
  cmdline(pid: number): Promise<string>;
  /** The exact arguments; [] when the process is gone. */
  argv(pid: number): Promise<string[]>;
  cwd(pid: number): Promise<string | null>;
  /** Tells a reused pid apart; undefined once the process has exited, zombies included. */
  startedAt(pid: number): Promise<string | undefined>;
};

const readCmdline = (pid: number) => readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");

export const procTable: ProcessTable = {
  async pids() {
    const out: number[] = [];
    for (const entry of await readdir("/proc")) {
      if (/^\d+$/.test(entry)) out.push(Number(entry));
    }
    return out;
  },
  cmdline: readCmdline,
  async argv(pid) {
    const raw = await readCmdline(pid);
    if (raw === "") return [];
    return (raw.endsWith("\0") ? raw.slice(0, -1) : raw).split("\0");
  },
  cwd: (pid) => readlink(`/proc/${pid}/cwd`).catch(() => null),
  async startedAt(pid) {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
    const end = stat.lastIndexOf(")");
    if (end < 0) return undefined;
    // After the command name in parentheses: the state (Z and X have exited), …, and 19 fields on, the start time.
    const fields = stat.slice(end + 2).split(" ");
    return fields[0] === "Z" || fields[0] === "X" ? undefined : fields[19];
  },
};
