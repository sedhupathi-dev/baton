import { readFile } from "node:fs/promises";

export type CpuTimes = { idle: number; total: number };
export type ProcReader = (path: string) => Promise<string>;

/** `/proc/loadavg` → the kernel's 1, 5 and 15 minute load averages. */
export function parseLoadavg(text: string): [number, number, number] {
  const [a, b, c] = text.trim().split(/\s+/).map(Number);
  if (a === undefined || b === undefined || c === undefined || [a, b, c].some(Number.isNaN)) throw new Error("unreadable /proc/loadavg");
  return [a, b, c];
}

/** `/proc/meminfo` → total and available memory in MB. */
export function parseMeminfo(text: string): { totalMb: number; availableMb: number } {
  const kb = (key: string) => {
    const m = text.match(new RegExp(`^${key}:\\s+(\\d+) kB`, "m"));
    if (!m?.[1]) throw new Error(`/proc/meminfo has no ${key}`);
    return Number(m[1]);
  };
  return { totalMb: Math.round(kb("MemTotal") / 1024), availableMb: Math.round(kb("MemAvailable") / 1024) };
}

/** `/proc/stat` → overall CPU time (idle and total) and the number of CPUs. */
export function parseStat(text: string): CpuTimes & { cpus: number } {
  const lines = text.split("\n");
  const fields = lines[0]
    ?.match(/^cpu\s+(.*)$/)?.[1]
    ?.split(/\s+/)
    .map(Number);
  if (!fields || fields.length < 4) throw new Error("unreadable /proc/stat");
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = fields;
  const cpus = lines.filter((l) => /^cpu\d+\s/.test(l)).length;
  return { idle: idle + iowait, total: user + nice + system + idle + iowait + irq + softirq + steal, cpus };
}

/** Share of CPU time that wasn't idle between two readings, 0–100. */
export function cpuPercent(a: CpuTimes, b: CpuTimes): number {
  const total = b.total - a.total;
  if (total <= 0) return 0;
  return Math.round((1 - (b.idle - a.idle) / total) * 1000) / 10;
}

export type MachineSample = {
  cpus: number;
  load1: number;
  load5: number;
  load15: number;
  cpuPercent: number;
  memoryTotalMb: number;
  memoryAvailableMb: number;
};

/** Reads the machine's load right now. Nothing is recorded; CPU use is measured over `sampleMs`. */
export async function sampleMachine({
  read = (p: string) => readFile(p, "utf8"),
  sampleMs = 1000,
  sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
}: {
  read?: ProcReader;
  sampleMs?: number;
  sleep?: (ms: number) => Promise<void>;
} = {}): Promise<MachineSample> {
  const first = parseStat(await read("/proc/stat"));
  await sleep(sampleMs);
  const [stat, loadavg, meminfo] = await Promise.all([read("/proc/stat"), read("/proc/loadavg"), read("/proc/meminfo")]);
  const second = parseStat(stat);
  const [load1, load5, load15] = parseLoadavg(loadavg);
  const mem = parseMeminfo(meminfo);
  return {
    cpus: second.cpus,
    load1,
    load5,
    load15,
    cpuPercent: cpuPercent(first, second),
    memoryTotalMb: mem.totalMb,
    memoryAvailableMb: mem.availableMb,
  };
}
