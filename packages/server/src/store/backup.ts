/**
 * The copy of the database made before it's upgraded: `<db>.bak-<last applied migration>-<UTC time>`, beside it.
 * A file with that name is always a checked, complete copy: it's written under a temporary name first. See
 * "Upgrading and going back" in docs/server-setup.md.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { open, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const BACKUPS_KEPT = 3;

export const BACKUP_DOCS = `"Upgrading and going back" in docs/server-setup.md`;

/** What follows `<db>.bak-` in a finished backup's name: the migration, the time, and a number if both were taken. */
const FINISHED = /^(\d{4}_\w+)-(\d{8}T\d{6}\.\d{3}Z)(?:-(\d+))?$/;
/** The same for a copy still being written, with the files SQLite may put beside it. */
const UNFINISHED = /^tmp-[0-9a-f]{16}(?:-journal|-wal|-shm)?$/;

/** The files beside `dbPath` whose name is `<db>.bak-<something matching pattern>`. */
async function filesLike(dbPath: string, pattern: RegExp): Promise<{ path: string; match: RegExpExecArray }[]> {
  const prefix = `${basename(dbPath)}.bak-`;
  const found: { path: string; match: RegExpExecArray }[] = [];
  for (const name of await readdir(dirname(dbPath))) {
    const match = name.startsWith(prefix) ? pattern.exec(name.slice(prefix.length)) : null;
    if (match) found.push({ path: join(dirname(dbPath), name), match });
  }
  return found;
}

/** The names of the migrations a database has had; none for a new (or empty) one. */
export function appliedMigrations(db: DatabaseSync): string[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kysely_migration'").get()) return [];
  return db
    .prepare("SELECT name FROM kysely_migration ORDER BY name")
    .all()
    .map((r) => String(r.name));
}

/** Makes what was written (or renamed) survive a power cut. */
async function sync(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** A file nobody else can ever read: created with no rights for others, then set to exactly 0600 (any umask). */
async function createPrivate(path: string): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.chmod(0o600);
  } finally {
    await handle.close();
  }
}

/** The source changed under the copy, so nothing can be said about the state it's in now. */
class SourceChanged extends Error {}

/**
 * The copy must be sound and be the database we meant to copy: opening a path that has gone would make a new, empty
 * and perfectly sound database, and another process may have upgraded the source in the meantime.
 */
function checkCopy(path: string, applied: string[]): void {
  const copy = new DatabaseSync(path);
  try {
    const problems = copy
      .prepare("PRAGMA integrity_check")
      .all()
      .map((r) => String(r.integrity_check))
      .filter((line) => line !== "ok");
    if (problems.length > 0) throw new Error(`the copy fails SQLite's integrity check: ${problems.slice(0, 3).join("; ")}`);
    if (appliedMigrations(copy).join() !== applied.join())
      throw new SourceChanged("the copy doesn't match the database (is something else changing it?)");
  } finally {
    copy.close();
  }
}

function freeName(dbPath: string, lastApplied: string, now: Date): string {
  const base = `${dbPath}.bak-${lastApplied}-${now.toISOString().replace(/[-:]/g, "")}`;
  let path = base;
  for (let n = 2; existsSync(path); n++) path = `${base}-${n}`;
  return path;
}

/**
 * Copies the open database (WAL included) to a new backup file and returns its path. `applied` are the migrations it
 * has had. Throws, leaving no backup behind, when the copy can't be written or isn't sound.
 */
export async function backupDatabase(db: DatabaseSync, dbPath: string, applied: string[], now: Date): Promise<string> {
  const temp = `${dbPath}.bak-tmp-${randomBytes(8).toString("hex")}`;
  try {
    for (const left of await filesLike(dbPath, UNFINISHED)) await rm(left.path, { force: true }); // from a crash
    // SQLite writes into an existing empty file and keeps its rights, so the copy is private from the first byte.
    await createPrivate(temp);
    db.prepare("VACUUM INTO ?").run(temp);
    checkCopy(temp, applied);
    await sync(temp);
    const path = freeName(dbPath, applied.at(-1) ?? "", now);
    await rename(temp, path);
    await sync(dirname(dbPath));
    return path;
  } catch (e) {
    await rm(temp, { force: true }).catch(() => {});
    const advice =
      e instanceof SourceChanged
        ? "It was not upgraded. Stop whatever else uses it, then start again"
        : `The database was not changed. Free disk space in ${dirname(dbPath)} or repair ${dbPath}, then start again`;
    throw new Error(`could not back up the database before upgrading it: ${(e as Error).message}. ${advice} (see ${BACKUP_DOCS}).`, {
      cause: e,
    });
  }
}

/**
 * Removes all but the newest backups; with `migration`, only among those made at that migration. `justMade` always
 * stays, whatever the clock says.
 */
export async function pruneBackups(dbPath: string, justMade: string, migration?: string): Promise<void> {
  const older = (await filesLike(dbPath, FINISHED))
    // By name: `justMade` may spell the same folder differently (`./`, `//`).
    .filter((f) => basename(f.path) !== basename(justMade) && (migration === undefined || f.match[1] === migration))
    .map((f) => ({ path: f.path, time: f.match[2] ?? "", n: Number(f.match[3] ?? 1) }))
    .sort((a, b) => b.time.localeCompare(a.time) || b.n - a.n);
  for (const { path } of older.slice(BACKUPS_KEPT - 1)) await rm(path, { force: true });
}
