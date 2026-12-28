import { lstat, mkdir, mkdtemp, readdir, rm, statfs, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { homePaths } from "../config/home.ts";
import { diskUsage, type UsageFs } from "./usage.ts";

let dir: string;
let paths: ReturnType<typeof homePaths>;
let now: Date;
const clock = { now: () => now };

async function file(path: string, bytes: number) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, Buffer.alloc(bytes, 1));
}
/** What these files and folders (not what's in them) take on disk. */
async function used(...path: string[]) {
  let total = 0;
  for (const p of path) total += (await lstat(p)).blocks * 512;
  return total;
}
const fsWith = (over: Partial<UsageFs>): UsageFs => ({
  readdir: (d) => readdir(d),
  lstat: (p) => lstat(p),
  statfs: (p) => statfs(p),
  ...over,
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "baton-usage-"));
  paths = homePaths(join(dir, "home"));
  await mkdir(paths.home);
  now = new Date("2026-11-22T10:00:00.000Z");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("diskUsage", () => {
  it("adds up each part of the home folder", async () => {
    const { home, db, profiles, runs, uploads, downloads, trash } = paths;
    await file(join(profiles, "id-a", "Default", "Cookies"), 40_000);
    await file(join(runs, "r_1", "log.jsonl"), 30_000);
    await file(join(uploads, "acct-a", "u1", "photo.png"), 20_000);
    await file(join(downloads, "id-a", "report.csv"), 10_000);
    await file(join(trash, "id-b", "Cookies"), 5000);
    for (const name of [db, `${db}-wal`, `${db}-shm`, `${db}.bak-0001_init-20261122T100000.000Z`]) await file(name, 8000);
    await file(join(home, "server.json"), 100);

    const d = await diskUsage({ paths, clock })();
    expect(d.parts).toEqual({
      profiles: await used(
        profiles,
        join(profiles, "id-a"),
        join(profiles, "id-a", "Default"),
        join(profiles, "id-a", "Default", "Cookies"),
      ),
      runs: await used(runs, join(runs, "r_1"), join(runs, "r_1", "log.jsonl")),
      uploads: await used(uploads, join(uploads, "acct-a"), join(uploads, "acct-a", "u1"), join(uploads, "acct-a", "u1", "photo.png")),
      downloads: await used(downloads, join(downloads, "id-a"), join(downloads, "id-a", "report.csv")),
      trash: await used(trash, join(trash, "id-b"), join(trash, "id-b", "Cookies")),
      database: await used(db, `${db}-wal`, `${db}-shm`),
      backups: await used(`${db}.bak-0001_init-20261122T100000.000Z`),
      other: await used(join(home, "server.json")),
    });
    expect(d.parts.profiles).toBeGreaterThanOrEqual(40_000);
    expect(d.total).toBe(Object.values(d.parts).reduce((a, b) => a + b, 0));
    expect(d.at).toBe(now.toISOString());
    expect(d.free).toBeGreaterThan(0);
  });

  it("counts a link itself, not what it points at", async () => {
    const outside = join(dir, "outside");
    await file(join(outside, "big"), 100_000);
    await symlink(outside, join(paths.home, "link"));

    const d = await diskUsage({ paths, clock })();
    expect(d.total).toBe(await used(join(paths.home, "link")));
  });

  it("skips what disappears while it counts", async () => {
    await file(join(paths.runs, "r_1", "gone"), 9000);
    await file(join(paths.runs, "r_1", "stays"), 9000);
    await mkdir(join(paths.runs, "r_2"));
    const fs = fsWith({
      // Deleted between being listed and being looked at.
      lstat: async (p) => {
        if (p.endsWith("gone")) await rm(p);
        return lstat(p);
      },
      readdir: async (d) => {
        if (d.endsWith("r_2")) await rm(d, { recursive: true });
        return readdir(d);
      },
    });
    const d = await diskUsage({ paths, clock, fs })();
    const r2 = d.parts.runs - (await used(paths.runs, join(paths.runs, "r_1"), join(paths.runs, "r_1", "stays")));
    expect(r2).toBeGreaterThanOrEqual(0); // the folder was looked at before it went; the file never was
    expect(r2).toBeLessThan(9000);
  });

  it("measures once for calls at the same time, and reuses the result for a minute", async () => {
    let measured = 0;
    const fs = fsWith({
      statfs: (p) => {
        measured++;
        return statfs(p);
      },
    });
    const disk = diskUsage({ paths, clock, fs });
    const [a, b] = await Promise.all([disk(), disk()]);
    expect(measured).toBe(1);
    expect(b).toBe(a);

    now = new Date(now.getTime() + 59_000);
    expect(await disk()).toBe(a);
    now = new Date(now.getTime() + 1000);
    expect((await disk()).at).toBe(now.toISOString());
    expect(measured).toBe(2);
  });

  it("measures again after a failure", async () => {
    let fail = true;
    const disk = diskUsage({
      paths,
      clock,
      fs: fsWith({
        statfs: async (p) => {
          if (fail) throw new Error("no answer");
          return statfs(p);
        },
      }),
    });
    await expect(disk()).rejects.toThrow("no answer");
    fail = false;
    expect((await disk()).total).toBe(0);
  });
});
