import { join } from "node:path";

/** Everything baton keeps lives under one folder, `BATON_HOME` (default `~/.baton`). */
export type HomePaths = {
  home: string;
  db: string;
  /** Encryption key for stored secrets (mode 0600, created on first secret when BATON_SECRET_KEY is unset). */
  secretKey: string;
  config: string;
  profiles: string;
  trash: string;
  /** Files handed to page file pickers from the live view. */
  uploads: string;
  /** Holds every profile's download folder. */
  downloads: string;
  watchdogPid: string;
  /** The local API socket: the CLI on this machine talks to the server through it, without a token. */
  socket: string;
  runs: string;
  runDir: (runId: string) => string;
  profileDir: (profileId: string) => string;
  /**
   * Where a profile's browser saves downloads. One folder per profile, not per run: Chrome's download folder is
   * browser-wide, so every connection to one browser has to name the same folder.
   */
  downloadDir: (profileId: string) => string;
};

export { batonHome as defaultHome } from "@baton/shared/cli-config";

export function homePaths(home: string): HomePaths {
  const profiles = join(home, "profiles");
  const runs = join(home, "runs");
  const downloads = join(home, "downloads");
  return {
    home,
    db: join(home, "baton.db"),
    secretKey: join(home, "secret.key"),
    config: join(home, "server.json"),
    profiles,
    trash: join(home, "trash"),
    uploads: join(home, "uploads"),
    downloads,
    watchdogPid: join(home, "watchdog.pid"),
    socket: join(home, "baton.sock"),
    runs,
    runDir: (id) => join(runs, id),
    profileDir: (id) => join(profiles, id),
    downloadDir: (id) => join(downloads, id),
  };
}
