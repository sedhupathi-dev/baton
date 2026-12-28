/** How much disk `BATON_HOME` takes, part by part. */
import type { Stats } from "node:fs";
import { lstat, readdir, statfs } from "node:fs/promises";
import { basename, join } from "node:path";
import type { DiskUse } from "@baton/shared";
import { type Clock, iso } from "../clock.ts";
import type { HomePaths } from "../config/home.ts";

/** The file system calls used, replaceable in tests. */
export type UsageFs = {
  readdir: (dir: string) => Promise<string[]>;
  lstat: (path: string) => Promise<Pick<Stats, "blocks" | "isDirectory">>;
  statfs: (path: string) => Promise<{ bavail: number; bsize: number }>;
};

export type UsageDeps = {
  paths: Pick<HomePaths, "home" | "db" | "profiles" | "runs" | "uploads" | "downloads" | "trash">;
  clock: Clock;
  fs?: UsageFs;
};

/** Folders read at once: adding up a large profile mustn't keep the server busy. */
const FOLDERS_AT_ONCE = 4;
/** A measurement is reused this long. */
const REUSE_MS = 60_000;

const realFs: UsageFs = { readdir: (dir) => readdir(dir), lstat: (path) => lstat(path), statfs: (path) => statfs(path) };

/** For what was deleted (or replaced by a file) while being counted. */
function vanished(e: unknown): null {
  const { code } = e as NodeJS.ErrnoException;
  if (code === "ENOENT" || code === "ENOTDIR") return null;
  throw e;
}

/** Space really used by a file or a folder tree, links not followed. */
async function spaceUsed(fs: UsageFs, path: string): Promise<number> {
  let total = 0;
  const pending: string[] = [];
  const count = async (entry: string) => {
    const stats = await fs.lstat(entry).catch(vanished);
    if (!stats) return;
    total += stats.blocks * 512;
    if (stats.isDirectory()) pending.push(entry);
  };
  const visit = async (dir: string) => {
    for (const name of (await fs.readdir(dir).catch(vanished)) ?? []) await count(join(dir, name));
  };
  await count(path);
  while (pending.length > 0) await Promise.all(pending.splice(-FOLDERS_AT_ONCE).map(visit));
  return total;
}

async function measure({ paths, clock, fs = realFs }: UsageDeps): Promise<DiskUse> {
  const parts = { profiles: 0, runs: 0, uploads: 0, downloads: 0, trash: 0, database: 0, backups: 0, other: 0 };
  const db = basename(paths.db);
  const folders = new Map<string, keyof typeof parts>(
    (["profiles", "runs", "uploads", "downloads", "trash"] as const).map((part) => [basename(paths[part]), part]),
  );
  const partOf = (name: string): keyof typeof parts => {
    if (name === db || name === `${db}-wal` || name === `${db}-shm`) return "database";
    if (name.startsWith(`${db}.bak-`)) return "backups";
    return folders.get(name) ?? "other";
  };
  for (const name of (await fs.readdir(paths.home).catch(vanished)) ?? []) {
    parts[partOf(name)] += await spaceUsed(fs, join(paths.home, name));
  }
  const disk = await fs.statfs(paths.home);
  return {
    at: iso(clock.now()),
    parts,
    total: Object.values(parts).reduce((sum, bytes) => sum + bytes, 0),
    free: disk.bavail * disk.bsize,
  };
}

/** Measures the disk use. Calls at the same time share one measurement, and its result is reused for a minute. */
export function diskUsage(deps: UsageDeps): () => Promise<DiskUse> {
  let last: DiskUse | null = null;
  let measuring: Promise<DiskUse> | null = null;
  return async () => {
    if (last && deps.clock.now().getTime() - Date.parse(last.at) < REUSE_MS) return last;
    measuring ??= measure(deps)
      .then((result) => {
        last = result;
        return result;
      })
      .finally(() => {
        measuring = null;
      });
    return measuring;
  };
}
