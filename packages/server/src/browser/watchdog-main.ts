/**
 * The watchdog process: `node watchdog-main.ts <BATON_HOME>`. Every 30 s it closes browsers whose lease ran out,
 * and exits when no browsers are left. It writes its pid to BATON_HOME/watchdog.pid. It never upgrades the database:
 * that's the server's job, and it stops the watchdog first. A schema it doesn't know ends it with an error.
 */
import { writeFile } from "node:fs/promises";
import { systemClock } from "../clock.ts";
import { homePaths } from "../config/home.ts";
import { eventBus } from "../events/bus.ts";
import { linuxPlatform } from "../os/platform.ts";
import { openStore } from "../store/db.ts";
import { createRepos } from "../store/repos/index.ts";
import { chromeProfileFiles } from "./profile-files.ts";
import { watchdogPass } from "./watchdog.ts";

const INTERVAL_MS = 30_000;
const home = process.argv[2];
if (!home) throw new Error("usage: watchdog-main.ts <BATON_HOME>");
const paths = homePaths(home);
const store = await openStore(paths.db, { migrate: false });
// Only now: one that can't run must not replace the pid of one that does.
await writeFile(paths.watchdogPid, String(process.pid));
const repos = createRepos(store.db);
const deps = {
  repos,
  processes: linuxPlatform.processes(paths.profiles),
  profileFiles: chromeProfileFiles,
  events: eventBus(repos, systemClock),
  clock: systemClock,
  paths,
};
for (;;) {
  const left = await watchdogPass(deps).catch(() => 1);
  if (left === 0) break;
  await new Promise((r) => setTimeout(r, INTERVAL_MS));
}
await store.close();
