import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** What the browser manager does to a profile folder before launching and after closing. */
export type ProfileFiles = {
  /** Before launch: make the folder, drop stale locks, set the preferences baton needs. */
  prepare: (dir: string) => Promise<void>;
  /** After a browser is gone: remove the lock files a killed Chrome leaves behind. */
  cleanStale: (dir: string) => Promise<void>;
  /** Before launch: make the downloads folder, empty (what an earlier browser saved no run can still pick up). */
  emptyDownloads: (dir: string) => Promise<void>;
};

const LOCKS = ["SingletonLock", "SingletonSocket", "SingletonCookie"] as const;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Sets what baton needs in Chrome's `Default/Preferences`, and leaves everything else in it alone:
 * - "exited cleanly", so there's no "restore pages?" bubble;
 * - no check for leaked passwords after a sign-in: its warning is a window of Chrome's own that blocks the page, and
 *   neither a script nor the live view can see or close it.
 */
export async function setPreferences(dir: string): Promise<void> {
  const file = join(dir, "Default", "Preferences");
  const prefs = await readPreferences(file);
  const profile = isRecord(prefs.profile) ? prefs.profile : {};
  if (profile.exit_type === "Normal" && profile.exited_cleanly === true && profile.password_manager_leak_detection === false) return;
  prefs.profile = { ...profile, exit_type: "Normal", exited_cleanly: true, password_manager_leak_detection: false };
  await mkdir(join(dir, "Default"), { recursive: true, mode: 0o700 });
  // Written next to it and moved into place, so a crash halfway can't damage the file.
  const next = `${file}.baton`;
  await rm(next, { force: true });
  await writeFile(next, JSON.stringify(prefs), { mode: 0o600 });
  await rename(next, file);
}

/** The preferences to start from: none in a new profile, or when the file is damaged. */
async function readPreferences(file: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  try {
    const prefs: unknown = JSON.parse(text);
    if (isRecord(prefs)) return prefs;
  } catch {}
  // Chrome does the same with a file it can't use: puts it aside under this name and starts from its defaults.
  await rename(file, `${file}.bad`);
  return {};
}

export const chromeProfileFiles: ProfileFiles = {
  async prepare(dir) {
    await mkdir(dir, { recursive: true });
    await chromeProfileFiles.cleanStale(dir);
    await setPreferences(dir);
  },
  async cleanStale(dir) {
    await Promise.all(LOCKS.map((f) => rm(join(dir, f), { force: true })));
  },
  async emptyDownloads(dir) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true, mode: 0o700 });
  },
};
