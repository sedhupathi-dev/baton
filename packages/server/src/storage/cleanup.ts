/**
 * Removes old uploads and downloads. Uploads: `uploads/<profile name>/<uuid>/<files>`; downloads:
 * `downloads/<profile id>/<files>`. This deletes files, so: links are never followed, nothing outside those two folders
 * is touched, and the files of a profile with a run under way are left alone.
 */
import type { Dirent } from "node:fs";
import { lstat, readdir, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { UNFINISHED_RUN_STATUSES } from "@baton/shared";
import type { Clock } from "../clock.ts";
import type { HomePaths } from "../config/home.ts";
import type { Repos } from "../store/repos/index.ts";

/** Profiles by both keys: upload folders are named after the profile, download folders after its id. */
export type ProfileKeys = { ids: ReadonlySet<string>; names: ReadonlySet<string> };

export type CleanupDeps = {
  paths: Pick<HomePaths, "uploads" | "downloads">;
  clock: Clock;
  /** Profiles with a run under way: their files are never touched. */
  busyProfiles: () => Promise<ProfileKeys>;
  /** Profiles with an open browser: their folders stay even when empty, because the browser still saves into them. */
  openBrowsers: () => Promise<ProfileKeys>;
  /**
   * When this home came to a version that deletes these files. The version before kept them for good, so their age
   * counts from then at the earliest: nobody loses files at the first start after an upgrade.
   */
  countFrom?: Date | null;
  /** Told how many are kept only because of `countFrom`, and when they go. */
  onKept?: (count: number, until: Date) => void;
  onError?: (context: string, error: unknown) => void;
};

/** `busyProfiles` and `openBrowsers` as the database knows them. */
export function profilesInUse(repos: {
  runs: Pick<Repos["runs"], "withStatus">;
  browsers: Pick<Repos["browsers"], "list">;
  profiles: Pick<Repos["profiles"], "byId">;
}): Pick<CleanupDeps, "busyProfiles" | "openBrowsers"> {
  return {
    async busyProfiles() {
      // Every run that hasn't ended, parked ones too: they can be resumed.
      const runs = await repos.runs.withStatus(UNFINISHED_RUN_STATUSES);
      return { ids: new Set(runs.map((r) => r.profileId)), names: new Set(runs.map((r) => r.profile)) };
    },
    async openBrowsers() {
      const ids = (await repos.browsers.list()).map((b) => b.profileId);
      const profiles = await Promise.all(ids.map((id) => repos.profiles.byId(id)));
      return { ids: new Set(ids), names: new Set(profiles.flatMap((p) => (p ? [p.name] : []))) };
    },
  };
}

const isMissing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";

/** The entries of a folder; none if it's missing or is anything but a real folder (a link to one included). */
async function entriesOf(dir: string): Promise<Dirent[]> {
  try {
    if (!(await lstat(dir)).isDirectory()) return [];
    return await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (isMissing(e)) return [];
    throw e;
  }
}

/** The newest change time of a file, or of a folder and everything in it. A link counts as itself. */
async function newestChange(path: string): Promise<number> {
  const stats = await lstat(path);
  let newest = stats.mtimeMs;
  if (stats.isDirectory()) {
    for (const name of await readdir(path)) newest = Math.max(newest, await newestChange(join(path, name)));
  }
  return newest;
}

/**
 * Removes uploads and downloads older than the retention time. Returns how many upload folders and downloads were
 * removed (the empty profile folders that go too aren't counted).
 */
export async function cleanupFiles(deps: CleanupDeps, retentionDays: number): Promise<number> {
  const { paths, clock, busyProfiles, openBrowsers, countFrom, onKept = () => {}, onError = () => {} } = deps;
  const retention = retentionDays * 24 * 60 * 60 * 1000;
  const cutoff = clock.now().getTime() - retention;
  const tooEarly = !!countFrom && countFrom.getTime() >= cutoff;
  let removed = 0;
  let kept = 0;

  /** One entry that can't be read or removed is reported, and the rest go on. */
  const attempt = async (path: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (e) {
      if (!isMissing(e)) onError(`cleaning up ${path}`, e);
    }
  };

  const clean = async (root: string, key: keyof ProfileKeys) => {
    await attempt(root, async () => {
      // Only real folders are profile folders: a link is never gone into.
      for (const profile of (await entriesOf(root)).filter((e) => e.isDirectory())) {
        const dir = join(root, profile.name);
        // Asked for each profile, just before its folder is handled: a run may have started meanwhile.
        if ((await busyProfiles())[key].has(profile.name)) continue;
        await attempt(dir, async () => {
          for (const entry of await entriesOf(dir)) {
            const path = join(dir, entry.name);
            await attempt(path, async () => {
              if ((await newestChange(path)) >= cutoff) return;
              if (tooEarly) {
                kept++;
                return;
              }
              await rm(path, { recursive: true }); // removes links, never what they point at
              removed++;
            });
          }
          if ((await readdir(dir)).length > 0 || (await openBrowsers())[key].has(profile.name)) return;
          // Its age is read after asking for open browsers: a browser opening meanwhile has made the folder anew.
          if ((await lstat(dir)).mtimeMs < cutoff) await rmdir(dir); // only ever removes an empty folder
        });
      }
    });
  };

  await clean(paths.uploads, "names");
  await clean(paths.downloads, "ids");
  if (countFrom && kept > 0) onKept(kept, new Date(countFrom.getTime() + retention));
  return removed;
}
