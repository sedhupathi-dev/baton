import { existsSync } from "node:fs";
import { chmod, lutimes, mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { UNFINISHED_RUN_STATUSES } from "@baton/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { homePaths } from "../config/home.ts";
import type { BrowserRecord, RunRecord } from "../store/repos/index.ts";
import { type CleanupDeps, cleanupFiles, type ProfileKeys, profilesInUse } from "./cleanup.ts";

const now = new Date("2026-11-22T10:00:00.000Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
const OLD = daysAgo(20);
const NEW = daysAgo(2);

let dir: string;
let paths: ReturnType<typeof homePaths>;
let busy: ProfileKeys;
let open: ProfileKeys;
let errors: string[];

const keys = (ids: string[] = [], names: string[] = []): ProfileKeys => ({ ids: new Set(ids), names: new Set(names) });

const deps = (over: Partial<CleanupDeps> = {}): CleanupDeps => ({
  paths,
  clock: { now: () => now },
  busyProfiles: async () => busy,
  openBrowsers: async () => open,
  onError: (context) => errors.push(context),
  ...over,
});
const clean = (over: Partial<CleanupDeps> = {}) => cleanupFiles(deps(over), 14);

/** Writes a file and dates it; its folders are dated afterwards with `date`. */
async function file(path: string, at: Date) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "x");
  await utimes(path, at, at);
}
const date = (path: string, at: Date) => utimes(path, at, at);
async function upload(profile: string, id: string, at: Date) {
  const folder = join(paths.uploads, profile, id);
  await file(join(folder, "photo.png"), at);
  await date(folder, at);
  return folder;
}
async function download(profile: string, name: string, at: Date) {
  const path = join(paths.downloads, profile, name);
  await file(path, at);
  return path;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "baton-cleanup-"));
  paths = homePaths(join(dir, "home"));
  busy = keys();
  open = keys();
  errors = [];
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("cleanupFiles", () => {
  it("removes what is older than the retention time, and keeps the rest", async () => {
    const oldUpload = await upload("acct-a", "u1", OLD);
    const newUpload = await upload("acct-a", "u2", NEW);
    const oldDownload = await download("id-a", "old.csv", OLD);
    const newDownload = await download("id-a", "new.csv", NEW);

    expect(await clean()).toBe(2);
    expect([oldUpload, newUpload, oldDownload, newDownload].map((p) => existsSync(p))).toEqual([false, true, false, true]);
    expect(errors).toEqual([]);
  });

  it("counts the age of files from the upgrade at the earliest, and says when they go", async () => {
    const paths = [await upload("acct-a", "u1", OLD), await download("id-a", "old.csv", OLD)];
    await download("id-a", "new.csv", NEW);
    const kept: [number, Date][] = [];
    const onKept = (count: number, until: Date) => kept.push([count, until]);

    expect(await clean({ countFrom: daysAgo(13), onKept })).toBe(0);
    expect(paths.map((p) => existsSync(p))).toEqual([true, true]);
    expect(kept).toEqual([[2, daysAgo(-1)]]);

    expect(await clean({ countFrom: daysAgo(15), onKept })).toBe(2);
    expect(paths.map((p) => existsSync(p))).toEqual([false, false]);
    expect(kept).toHaveLength(1);
  });

  it("judges an upload folder as a whole, by the newest of it and its files", async () => {
    const newFile = await upload("acct-a", "u1", OLD);
    await file(join(newFile, "second.png"), NEW);
    await date(newFile, OLD);
    const newFolder = await upload("acct-a", "u2", OLD);
    await date(newFolder, NEW);

    expect(await clean()).toBe(0);
    expect(await readdir(newFile)).toEqual(["photo.png", "second.png"]);
    expect(await readdir(newFolder)).toEqual(["photo.png"]);
  });

  it("leaves a busy profile's files in both folders: uploads by name, downloads by id", async () => {
    const busyUpload = await upload("acct-a", "u1", OLD);
    const busyDownload = await download("id-a", "report.csv", OLD);
    const freeUpload = await upload("acct-b", "u1", OLD);
    const freeDownload = await download("id-b", "report.csv", OLD);
    busy = keys(["id-a"], ["acct-a"]);

    expect(await clean()).toBe(2);
    expect([busyUpload, busyDownload, freeUpload, freeDownload].map((p) => existsSync(p))).toEqual([true, true, false, false]);
  });

  it("asks again for each profile: one that gets busy during the cleanup keeps its files", async () => {
    const uploads = [await upload("acct-a", "u1", OLD), await upload("acct-b", "u1", OLD)];
    const downloads = [await download("id-a", "a.csv", OLD), await download("id-b", "b.csv", OLD)];
    let asked = 0;
    // Nothing is busy at the first question; from then on a run of every profile is under way.
    const busyProfiles = async () => (asked++ === 0 ? keys() : keys(["id-a", "id-b"], ["acct-a", "acct-b"]));

    expect(await clean({ busyProfiles })).toBe(1);
    expect(asked).toBe(4);
    expect(uploads.filter((p) => existsSync(p))).toHaveLength(1);
    expect(downloads.filter((p) => existsSync(p))).toHaveLength(2);
  });

  it("cleans the folders of a deleted profile, and removes them once they are old and empty", async () => {
    const uploads = join(paths.uploads, "gone");
    const downloads = join(paths.downloads, "id-gone");
    await mkdir(uploads, { recursive: true });
    await mkdir(downloads, { recursive: true });
    await date(uploads, OLD);
    await date(downloads, OLD);
    const left = await download("id-other", "old.csv", OLD);

    expect(await clean()).toBe(1);
    expect(existsSync(uploads)).toBe(false);
    expect(existsSync(downloads)).toBe(false);
    // Emptied just now, so the folder itself is new: it goes in a later cleanup.
    expect(existsSync(left)).toBe(false);
    expect(existsSync(dirname(left))).toBe(true);
    expect(existsSync(paths.uploads)).toBe(true);
    expect(existsSync(paths.downloads)).toBe(true);
  });

  it("keeps an empty folder that is new", async () => {
    const downloads = join(paths.downloads, "id-a");
    await mkdir(downloads, { recursive: true });
    await date(downloads, NEW);

    await clean();
    expect(existsSync(downloads)).toBe(true);
  });

  it("keeps the empty folders of a profile whose browser is open", async () => {
    const uploads = join(paths.uploads, "acct-a");
    const downloads = join(paths.downloads, "id-a");
    await mkdir(uploads, { recursive: true });
    await mkdir(downloads, { recursive: true });
    await date(uploads, OLD);
    await date(downloads, OLD);
    open = keys(["id-a"], ["acct-a"]);

    await clean();
    expect(existsSync(uploads)).toBe(true);
    expect(existsSync(downloads)).toBe(true);
  });

  it("never follows a symbolic link, and touches nothing outside the two folders", async () => {
    const outside = join(dir, "outside");
    const precious = join(outside, "u1", "keep.txt");
    await file(precious, OLD);
    await date(dirname(precious), OLD);
    await date(outside, OLD);
    const elsewhere = join(paths.home, "profiles", "id-a", "Cookies");
    await file(elsewhere, OLD);
    const link = async (path: string) => {
      await mkdir(dirname(path), { recursive: true });
      await symlink(outside, path);
      await lutimes(path, OLD, OLD);
    };
    // As a profile folder, as an entry of one, and inside an upload folder.
    await link(join(paths.uploads, "linked"));
    await link(join(paths.downloads, "linked"));
    await link(join(paths.downloads, "id-a", "entry"));
    const folder = await upload("acct-a", "u1", OLD);
    await link(join(folder, "inner"));
    await date(folder, OLD);

    expect(await clean()).toBe(2); // the upload folder and the link among the downloads
    expect(existsSync(precious)).toBe(true);
    expect(existsSync(elsewhere)).toBe(true);
    expect(await readdir(paths.uploads)).toContain("linked");
    expect(await readdir(paths.downloads)).toContain("linked");
    expect(errors).toEqual([]);
  });

  it("does nothing through an uploads or downloads folder that is itself a link", async () => {
    const outside = join(dir, "outside");
    const precious = join(outside, "acct-a", "u1", "keep.txt");
    await file(precious, OLD);
    await date(dirname(precious), OLD);
    await mkdir(paths.home, { recursive: true });
    await symlink(outside, paths.uploads);
    await symlink(outside, paths.downloads);

    expect(await clean()).toBe(0);
    expect(existsSync(precious)).toBe(true);
  });

  it("is fine with missing folders", async () => {
    expect(await clean()).toBe(0);
    expect(errors).toEqual([]);
  });

  // Root can remove anything, so there's nothing to fail on.
  it.skipIf(process.getuid?.() === 0)("goes on when one entry can't be removed", async () => {
    const stuck = await upload("acct-a", "u1", OLD);
    const other = await upload("acct-a", "u2", OLD);
    const later = await download("id-a", "old.csv", OLD);
    await chmod(stuck, 0o500);
    try {
      expect(await clean()).toBe(2);
      expect([stuck, other, later].map((p) => existsSync(p))).toEqual([true, false, false]);
      expect(errors).toEqual([`cleaning up ${stuck}`]);
    } finally {
      await chmod(stuck, 0o700);
    }
  });
});

describe("profilesInUse", () => {
  const run = (status: string, n: number) => ({ status, profileId: `id-${n}`, profile: `acct-${n}` }) as RunRecord;

  it("counts every run that hasn't ended as under way", async () => {
    const all = ["queued", "running", "resting", "needs_takeover", "parked", "done", "failed", "stopped"].map(run);
    const inUse = profilesInUse({
      runs: { withStatus: async (statuses) => all.filter((r) => statuses.includes(r.status)) },
      browsers: { list: async () => [] },
      profiles: { byId: async () => undefined },
    });
    const busyNow = await inUse.busyProfiles();
    expect([...busyNow.ids]).toEqual(UNFINISHED_RUN_STATUSES.map((s) => `id-${all.findIndex((r) => r.status === s)}`));
    expect(busyNow.ids.size).toBe(5);
    expect(busyNow.names.has("acct-4")).toBe(true); // parked
    expect(busyNow.names.has("acct-5")).toBe(false); // done
  });

  it("names the profiles of open browsers by id and name", async () => {
    const inUse = profilesInUse({
      runs: { withStatus: async () => [] },
      browsers: { list: async () => [{ profileId: "id-a" } as BrowserRecord, { profileId: "id-gone" } as BrowserRecord] },
      profiles: { byId: async (id) => (id === "id-a" ? ({ name: "acct-a" } as never) : undefined) },
    });
    const openNow = await inUse.openBrowsers();
    expect([...openNow.ids]).toEqual(["id-a", "id-gone"]);
    expect([...openNow.names]).toEqual(["acct-a"]);
  });
});
