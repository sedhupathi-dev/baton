import { describe, expect, it } from "vitest";
import { cpuPercent, parseLoadavg, parseMeminfo, parseStat, sampleMachine } from "./proc.ts";

const STAT = (user: number, idle: number) =>
  `cpu  ${user} 0 0 ${idle} 0 0 0 0 0 0\ncpu0 1 0 0 1 0 0 0 0 0 0\ncpu1 1 0 0 1 0 0 0 0 0 0\nintr 1\n`;

describe("/proc parsing", () => {
  it("reads load averages", () => {
    expect(parseLoadavg("0.19 0.36 0.55 1/814 28835\n")).toEqual([0.19, 0.36, 0.55]);
  });
  it("reads memory in MB", () => {
    expect(parseMeminfo("MemTotal:       7494656 kB\nMemFree: 1 kB\nMemAvailable:   5628928 kB\n")).toEqual({
      totalMb: 7319,
      availableMb: 5497,
    });
  });
  it("counts CPUs and computes CPU use between readings", () => {
    const a = parseStat(STAT(100, 900));
    const b = parseStat(STAT(150, 950));
    expect(a.cpus).toBe(2);
    expect(cpuPercent(a, b)).toBe(50);
  });
  it("samples without waiting in tests", async () => {
    const files = new Map([
      ["/proc/loadavg", "1.5 1.0 0.5 1/1 1"],
      ["/proc/meminfo", "MemTotal: 2048 kB\nMemAvailable: 1024 kB\n"],
    ]);
    let reads = 0;
    const sample = await sampleMachine({
      read: async (p) => (p === "/proc/stat" ? STAT(reads++ === 0 ? 0 : 25, reads === 1 ? 0 : 75) : (files.get(p) ?? "")),
      sleep: async () => {},
    });
    expect(sample).toMatchObject({ cpus: 2, load1: 1.5, memoryAvailableMb: 1, cpuPercent: 25 });
  });
});
