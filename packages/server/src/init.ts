import { mkdir } from "node:fs/promises";
import { asActor } from "./audit/actor.ts";
import { auditLog } from "./audit/log.ts";
import { authService } from "./auth/service.ts";
import { ensureWatchdog, stopWatchdogs } from "./browser/watchdog.ts";
import { systemClock } from "./clock.ts";
import { type HomePaths, homePaths } from "./config/home.ts";
import { readServerConfig, type ServerConfig, writeServerConfig } from "./config/server-config.ts";
import { inUse } from "./http/local-socket.ts";
import { linuxPlatform, type Platform } from "./os/platform.ts";
import { secretMasker } from "./secrets/mask.ts";
import { openStore, type Store } from "./store/db.ts";
import { createRepos } from "./store/repos/index.ts";

export type InitOptions = {
  home: string;
  host?: string | undefined;
  port?: number | undefined;
  /** New admin password; undefined keeps the current one (it must exist). */
  password?: string | undefined;
  /** Where to say that the database was backed up; default: stderr. */
  log?: (line: string) => void;
  /** Operating-system adapters; default: Linux. */
  platform?: Platform;
};

export type InitResult = { config: ServerConfig; passwordChanged: boolean };

/**
 * Opens the home's database, upgrading it if this version has to (used by `serve` and `init`). Before an upgrade:
 * no other server may be using the home, and the watchdog, which has the database open, is stopped.
 */
export async function openHomeStore(
  paths: HomePaths,
  log: (line: string) => void,
  platform: Pick<Platform, "table" | "localAddress"> = linuxPlatform,
): Promise<{ store: Store; upgraded: boolean }> {
  let stopped = 0;
  let upgraded = false;
  const localSocket = platform.localAddress(paths);
  try {
    const store = await openStore(paths.db, {
      beforeUpgrade: async () => {
        if (await inUse(localSocket))
          throw new Error(
            `baton is already running with this home (${localSocket} answers), and the database has to be upgraded: ` +
              "stop that server first. The database was not changed.",
          );
        stopped = await stopWatchdogs(paths.home, { table: platform.table });
      },
      onBackup: (path) => {
        upgraded = true;
        log(`backed up the database to ${path} before upgrading it`);
      },
    });
    return { store, upgraded };
  } catch (e) {
    if (stopped === 0) throw e;
    throw new Error(`${(e as Error).message} The watchdog was stopped: open browsers aren't watched until the server starts again.`, {
      cause: e,
    });
  }
}

/**
 * First-time (or repeated) setup on the server machine, without a running server: where to listen, the admin
 * password for the web UI. The CLI on this machine needs nothing: it uses the local socket.
 */
export async function runInit({
  home,
  host,
  port,
  password,
  log = (line) => void process.stderr.write(`${line}\n`),
  platform = linuxPlatform,
}: InitOptions): Promise<InitResult> {
  const paths = homePaths(home);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const previous = await readServerConfig(paths.config);
  const config: ServerConfig = { ...previous, host: host ?? previous?.host ?? "127.0.0.1", port: port ?? previous?.port ?? 4700 };
  const { store, upgraded } = await openHomeStore(paths, log, platform);
  try {
    const repos = createRepos(store.db);
    // An upgrade leaves no watchdog (this run or an earlier, failed one stopped it), and no server is here to start one.
    if (upgraded && (await repos.browsers.list()).length > 0) await ensureWatchdog(paths, { table: platform.table });
    // Only sets the password here; nobody signs in, so the licence doesn't matter.
    // The entry about the password holds only the user's name, and there may be no key to read secrets with yet.
    const audit = auditLog({
      db: store.db,
      clock: systemClock,
      mask:
        async () =>
        (extra = []) =>
          secretMasker(extra),
    });
    const auth = authService(repos, systemClock, { has: () => false }, audit);
    if (password !== undefined) await asActor({ user: null, via: "cli", address: null }, () => auth.setPassword(password));
    else if (!(await auth.hasPassword())) throw new Error("an admin password is needed the first time");
    await writeServerConfig(paths.config, config);
    return { config, passwordChanged: password !== undefined };
  } finally {
    await store.close();
  }
}
