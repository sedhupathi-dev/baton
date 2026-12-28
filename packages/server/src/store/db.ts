import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Kysely, SqliteDialect, sql } from "kysely";
import { type MigrationProvider, Migrator } from "kysely/migration";
import { appliedMigrations, BACKUP_DOCS, backupDatabase, pruneBackups } from "./backup.ts";
import { kyselyDatabase } from "./dialect.ts";
import { migrationProvider } from "./migrations.ts";
import type { DB } from "./tables.ts";
import { lockUpgrade } from "./upgrade-lock.ts";

export type Store = { db: Kysely<DB>; close: () => Promise<void> };

export type StoreOptions = {
  /** False: never migrate, and refuse a schema that isn't exactly this version's (the watchdog). */
  migrate?: boolean;
  /** The schema changes; tests add their own. */
  migrations?: MigrationProvider;
  /**
   * Called before an existing database is backed up and migrated, while no other process can upgrade it. Throwing
   * leaves the database as it is.
   */
  beforeUpgrade?: () => Promise<void>;
  /** Told where the backup is, before the migration starts. */
  onBackup?: (path: string) => void;
  now?: () => Date;
  /** How long to wait for another process's upgrade of the same database. */
  lockWaitMs?: number;
};

/**
 * Kysely runs SQLite migrations statement by statement. SQLite can roll back schema changes, so run them all in one
 * transaction: after a failure or a power cut the database is either the old one or the new one.
 */
class AtomicSqliteDialect extends SqliteDialect {
  override createAdapter() {
    return Object.defineProperty(super.createAdapter(), "supportsTransactionalDdl", { value: true });
  }
}

/** When a database had one of its schema changes; null if it hasn't. */
export async function migratedAt(db: Kysely<DB>, migration: string): Promise<Date | null> {
  const { rows } = await sql<{ timestamp: string }>`SELECT timestamp FROM kysely_migration WHERE name = ${migration}`.execute(db);
  const at = new Date(rows[0]?.timestamp ?? Number.NaN);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** Runs a first read of the database; a file that can't even be read gets an error that says what to do. */
function firstRead<T>(path: string, read: () => T): T {
  try {
    return read();
  } catch (e) {
    throw new Error(
      `could not read the database ${path}: ${(e as Error).message}. ` + `Repair it or restore a backup (see ${BACKUP_DOCS}).`,
      { cause: e },
    );
  }
}

/** What the database has had and what it still needs. Refuses one that a newer version upgraded. */
function readSchema(raw: DatabaseSync, path: string, known: string[]): { applied: string[]; pending: string[] } {
  const applied = firstRead(path, () => appliedMigrations(raw));
  const unknown = applied.filter((name) => !known.includes(name));
  if (unknown.length > 0) {
    throw new Error(
      `this database was upgraded by a newer baton (it has ${unknown.join(", ")}, which this version doesn't know). ` +
        `Run that version again, or restore the backup made before the upgrade: see ${BACKUP_DOCS}.`,
    );
  }
  return { applied, pending: known.filter((name) => !applied.includes(name)) };
}

/** True only when the database can be read and has had exactly these migrations. */
function stillAt(raw: DatabaseSync, applied: string[]): boolean {
  try {
    return appliedMigrations(raw).join() === applied.join();
  } catch {
    return false;
  }
}

/** Brings the database to this version's schema, one process at a time. */
async function upgrade(raw: DatabaseSync, db: Kysely<DB>, path: string, options: StoreOptions): Promise<void> {
  const { migrate = true, migrations = migrationProvider, lockWaitMs } = options;
  const known = Object.keys(await migrations.getMigrations()).sort();
  const { pending } = readSchema(raw, path, known);
  if (!migrate) {
    if (pending.length > 0) throw new Error(`the database isn't upgraded yet (missing ${pending.join(", ")})`);
    return;
  }
  const release = path !== ":memory:" && pending.length > 0 ? await lockUpgrade(path, lockWaitMs) : undefined;
  try {
    await migrateWithBackup(raw, db, path, known, options);
  } finally {
    release?.();
  }
}

/** Migrates what's pending, with a backup first when there is something to lose. */
async function migrateWithBackup(
  raw: DatabaseSync,
  db: Kysely<DB>,
  path: string,
  known: string[],
  { migrations = migrationProvider, beforeUpgrade, onBackup, now = () => new Date() }: StoreOptions,
): Promise<void> {
  // Read again: another process may have upgraded it while we waited for the lock.
  const { applied, pending } = readSchema(raw, path, known);
  const last = applied.at(-1);
  let backup: string | undefined;
  if (path !== ":memory:" && last !== undefined && pending.length > 0) {
    await beforeUpgrade?.();
    backup = await backupDatabase(raw, path, applied, now());
    onBackup?.(backup);
    // An upgrade that fails again and again (the service restarts) must not fill the disk.
    await pruneBackups(path, backup, last).catch(() => {});
  }
  if (path !== ":memory:") raw.exec("PRAGMA journal_mode = WAL;");

  const { error, results } = await new Migrator({ db, provider: migrations }).migrateToLatest();
  const failed = results?.find((r) => r.status === "Error");
  if (error || failed) {
    let saved = "";
    if (backup) {
      const state = stillAt(raw, applied) ? "The database was not changed" : "Check the database before using it";
      saved = ` ${state}; a copy from before the upgrade is in ${backup} (see ${BACKUP_DOCS}).`;
    }
    throw new Error(`database migration failed${failed ? ` at ${failed.migrationName}` : ""}: ${String(error)}.${saved}`);
  }
  // The upgrade worked: failing to tidy up old copies is no reason to stop.
  if (backup) await pruneBackups(path, backup).catch(() => {});
}

/**
 * Opens (and migrates) the database. WAL mode and full sync: after a power cut the last finished change is there,
 * and a half-made one isn't. `:memory:` for tests.
 */
export async function openStore(path: string, options: StoreOptions = {}): Promise<Store> {
  // Opening would create an empty file, which only the migrating server may do.
  if (options.migrate === false && path !== ":memory:" && !existsSync(path)) throw new Error(`there is no database at ${path}`);
  const raw = new DatabaseSync(path);
  const db = new Kysely<DB>({ dialect: new AtomicSqliteDialect({ database: kyselyDatabase(raw) }) });
  try {
    raw.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    if (path !== ":memory:") firstRead(path, () => raw.exec("PRAGMA synchronous = FULL;"));
    await upgrade(raw, db, path, options);
  } catch (e) {
    await db.destroy();
    if (raw.isOpen) raw.close();
    throw e;
  }
  return { db, close: () => db.destroy() };
}
