/**
 * One upgrade at a time per database. The lock is SQLite's own exclusive lock on a small empty file beside the
 * database, so the system releases it when its process dies: a power cut leaves nothing stale. The file stays:
 * removing it would let two processes lock two different files.
 */
import { DatabaseSync } from "node:sqlite";

export const UPGRADE_WAIT_MS = 30_000;

const SQLITE_BUSY = 5;
const busy = (e: unknown) => ((e as { errcode?: number }).errcode ?? 0) % 256 === SQLITE_BUSY;

/**
 * Waits for the lock, without blocking the event loop, and returns what releases it. Throws when another process
 * still holds it after `waitMs`.
 */
export async function lockUpgrade(dbPath: string, waitMs = UPGRADE_WAIT_MS): Promise<() => void> {
  const path = `${dbPath}.upgrade-lock`;
  const until = Date.now() + waitMs;
  let lock: DatabaseSync | undefined;
  try {
    lock = new DatabaseSync(path); // no busy timeout: SQLite would wait by blocking
    for (;;) {
      try {
        // The journal stays in memory: taking the lock writes nothing, so a full disk can't stop it.
        lock.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE");
        const held = lock;
        return () => held.close();
      } catch (e) {
        if (!busy(e) || Date.now() >= until) throw e;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } catch (e) {
    lock?.close();
    if (busy(e))
      throw new Error(`another baton is upgrading this database (${dbPath}). Wait for it to finish, then start again.`, {
        cause: e,
      });
    throw new Error(`could not lock the database for upgrading (${path}): ${(e as Error).message}`, { cause: e });
  }
}
