import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { ApiError, effectiveGlobal } from "@baton/shared";
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { serveStatic } from "@hono/node-server/serve-static";
import { createNodeWebSocket } from "@hono/node-ws";
import type { Hono } from "hono";
import { asActor, SYSTEM } from "./audit/actor.ts";
import { auditLog } from "./audit/log.ts";
import { signInLimits } from "./auth/limits.ts";
import { authService } from "./auth/service.ts";
import { signInGuard } from "./auth/sign-in.ts";
import { usersService } from "./auth/users.ts";
import type { Display } from "./browser/display.ts";
import { downloadFolders } from "./browser/downloads.ts";
import { chromeLauncher, closeBrowserCleanly, pingBrowser } from "./browser/launcher.ts";
import { browserManager } from "./browser/manager.ts";
import { chromeProfileFiles } from "./browser/profile-files.ts";
import { signInToProxy } from "./browser/proxy-sign-in.ts";
import { ensureWatchdog } from "./browser/watchdog.ts";
import { catalogService } from "./catalog.ts";
import { messageQueue } from "./channels/queue.ts";
import { type Outbound, sender } from "./channels/send.ts";
import { channelsService } from "./channels/service.ts";
import { iso, systemClock } from "./clock.ts";
import { homePaths } from "./config/home.ts";
import { eventBus } from "./events/bus.ts";
import { hookRunner } from "./hooks/runner.ts";
import { hooksService } from "./hooks/service.ts";
import { createApi } from "./http/api.ts";
import { addLiveRoute, LIVE_MAX_MESSAGE_BYTES } from "./http/live-route.ts";
import { listenOnSocket } from "./http/local-socket.ts";
import { mcpRoute } from "./http/mcp-route.ts";
import { openHomeStore } from "./init.ts";
import { LICENCE_PUBLIC_KEYS } from "./licence/public-keys.ts";
import { licenceService } from "./licence/service.ts";
import { linkBase } from "./links/address.ts";
import { linksService } from "./links/service.ts";
import { browserWsUrl, connectCdp } from "./live/cdp.ts";
import { liveHub } from "./live/hub.ts";
import { keyedLock } from "./lock.ts";
import { linuxPlatform, type Platform } from "./os/platform.ts";
import { automationsService } from "./runs/automations.ts";
import { forkRunProcesses, type RunProcessLauncher } from "./runs/processes.ts";
import { runsService } from "./runs/service.ts";
import { statsService } from "./runs/stats.ts";
import { createKeyManager, takeSecretKeyFromEnv } from "./secrets/key.ts";
import { secretsService } from "./secrets/service.ts";
import { cleanupFiles, profilesInUse } from "./storage/cleanup.ts";
import { diskUsage } from "./storage/usage.ts";
import { migratedAt } from "./store/db.ts";
import { createRepos } from "./store/repos/index.ts";
import { scopedSettingsOf } from "./store/scoped.ts";

export type Logger = (line: string) => void;

export type ServerOptions = {
  home: string;
  host: string;
  port: number;
  /** From server.json: reverse proxies to believe, and the address used from outside. */
  trustedProxies?: string[] | undefined;
  publicUrl?: string | undefined;
  log?: Logger;
  /** How often browsers are checked and leases renewed. */
  sweepIntervalMs?: number;
  /** The built web UI; default: packages/web/dist next to this package. */
  webRoot?: string;
  /** Operating-system adapters; default: Linux. */
  platform?: Platform;
  /** Where browsers draw; wins over `platform.display()` when set. Tests pass their own. */
  display?: Display;
  /** How run processes start; default: forked Node processes. */
  runProcesses?: RunProcessLauncher;
  /** Cleanly close open browsers when stopping (on in containers, where Chrome is killed with PID 1). */
  closeBrowsersOnStop?: boolean;
  /** How messages get out. Tests point it at servers of their own; nothing a user can set reaches it. */
  outbound?: Outbound;
};

/** Closes one tab through the browser's DevTools HTTP endpoint. */
async function closeTabOverCdp(port: number, targetId: string): Promise<void> {
  await fetch(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(targetId)}`, { signal: AbortSignal.timeout(5000) });
}

export const DEFAULT_WEB_ROOT = fileURLToPath(new URL("../../web/dist/", import.meta.url));

/** Serves the web UI's files, and index.html for its routes (the UI routes in the browser). */
function addWebUi(app: Hono, root: string) {
  if (!existsSync(root)) {
    app.get("*", (c) => c.text("The web UI isn't built yet: run `pnpm -C packages/web build`, then reload.", 503));
    return;
  }
  app.use("*", serveStatic({ root }));
  app.get("*", serveStatic({ root, path: "index.html" }));
}

export type RunningServer = {
  url: string;
  /** Stops serving and checking. Browsers keep running; the next start reattaches to them. */
  stop: () => Promise<void>;
};

const DAY_MS = 24 * 60 * 60 * 1000;
/** How often idle MCP sessions are ended. */
const MCP_SWEEP_MS = 30_000;

/** The composition root: builds every module with its real dependencies, recovers, and starts serving. */
export async function startServer({
  home,
  host,
  port,
  trustedProxies = [],
  publicUrl,
  log = () => {},
  sweepIntervalMs = 30_000,
  webRoot = DEFAULT_WEB_ROOT,
  platform = linuxPlatform,
  display,
  runProcesses = forkRunProcesses,
  closeBrowsersOnStop = false,
  outbound,
}: ServerOptions): Promise<RunningServer> {
  // Capture and remove BATON_SECRET_KEY before anything spawns child processes (hooks, runs, browsers).
  const envSecretKey = takeSecretKeyFromEnv();
  const paths = homePaths(home);
  await mkdir(home, { recursive: true, mode: 0o700 });
  await chmod(home, 0o700); // the socket and the profiles inside are only for this user
  await mkdir(paths.profiles, { recursive: true, mode: 0o700 });
  await mkdir(paths.trash, { recursive: true, mode: 0o700 });
  await mkdir(paths.runs, { recursive: true, mode: 0o700 });

  if (publicUrl?.startsWith("https://") && trustedProxies.length === 0)
    log("publicUrl is set but trustedProxies is empty: a proxy on this machine would look like this machine itself");
  const { store } = await openHomeStore(paths, log, platform);
  const repos = createRepos(store.db);
  const clock = systemClock;
  const onError = (context: string, e: unknown) =>
    log(`error while ${context}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  const events = eventBus(repos, clock, (e) => onError("notifying an event listener", e));
  const settings = async () => effectiveGlobal(await repos.settings.getGlobal());
  const machine = platform.machine();
  const downloads = downloadFolders(async (port) => connectCdp(await browserWsUrl(port)), onError);

  const audit = auditLog({ db: store.db, clock, mask: () => secrets.maskerForAudit(), onError });
  const browsers = browserManager({
    repos,
    processes: platform.processes(paths.profiles),
    launcher: chromeLauncher,
    display: display ?? platform.display(),
    profileFiles: chromeProfileFiles,
    ping: pingBrowser,
    closeCleanly: closeBrowserCleanly,
    events,
    audit,
    clock,
    paths,
    proxySecret: async (name, profile) => (await secrets.resolve(name, profile))?.value ?? null,
    proxySecretIdentity: (name, profile) => secrets.identify(name, profile),
    signInToProxy: async (port, login) => signInToProxy(async () => connectCdp(await browserWsUrl(port)), login),
    claimDownloads: downloads.claim,
    forgetDownloads: downloads.forget,
    machine,
    newId: randomUUID,
    onOpened: () => void ensureWatchdog(paths, { table: platform.table }).catch((e: unknown) => onError("starting the watchdog", e)),
    onError,
  });
  const keyManager = createKeyManager({ keyFile: paths.secretKey, envKey: envSecretKey });
  const secrets = secretsService({ repos, keyManager, events, clock, newId: randomUUID, audit });
  const licence = await licenceService({ home, publicKeys: LICENCE_PUBLIC_KEYS, clock, events, audit });
  const catalog = catalogService({ repos, browsers, events, clock, paths, newId: randomUUID, secrets, licence, audit });
  const automations = automationsService({ repos, processes: runProcesses, events, clock, audit });
  const stats = statsService({ repos, clock, onError });
  const runs = runsService({
    repos,
    stats,
    browsers,
    processes: runProcesses,
    events,
    audit,
    secrets,
    clock,
    paths,
    newId: randomUUID,
    claimDownloads: downloads.claim,
    closeTab: closeTabOverCdp,
    onError,
    profileSettings: (profileId) => scopedSettingsOf(repos, profileId),
    newClaimId: () => `cl_${randomBytes(18).toString("base64url")}`,
  });
  const hooks = hooksService({ repos, clock, newId: randomUUID, audit });
  const hookRuns = hookRunner({ repos, events, home, runDir: paths.runDir, shell: platform.shell, onError });
  const inUse = profilesInUse(repos);
  // 0.2.0 ended at the migration before this one, and never deleted uploads and downloads. In a new home this is its
  // first start, so only files copied in from elsewhere are kept longer.
  const countFrom = await migratedAt(store.db, "0008_request_key");
  const onKept = (count: number, until: Date) =>
    log(
      `old files in uploads/ and downloads/ (${count}) will be deleted after ${until.toISOString()}: ` +
        "copy what you want to keep, or raise the setting retentionDays",
    );
  /** Old runs, then old uploads and downloads. */
  const purgeRuns = async () => {
    const { retentionDays } = await settings();
    await runs.purge(retentionDays);
    await messages.purge();
    await audit.cut((await settings()).auditDays);
    await cleanupFiles({ paths, clock, ...inUse, countFrom, onKept, onError }, retentionDays);
  };
  const auth = authService(repos, clock, licence, audit, async () => {
    const s = await settings();
    return { idleDays: s.sessionIdleDays, maxDays: s.sessionMaxDays };
  });
  /** Where this server listens; filled in once it does. */
  let listening = `http://${host}:${port}`;
  const links = linksService({
    repos,
    audit,
    clock,
    licence,
    settings,
    base: () => linkBase(publicUrl, listening),
    limits: signInLimits(clock),
    release: runs.releaseLink,
    onError,
  });
  const users = usersService({
    repos,
    licence,
    clock,
    changed: async () => {
      await auth.recheck();
      await links.recheck();
    },
    audit,
  });
  const stoppingMessages = new AbortController();
  const send = sender(outbound);
  const channelTurn = keyedLock();
  const channels = channelsService({
    turn: channelTurn,
    repos,
    secrets,
    licence,
    audit,
    clock,
    newId: randomUUID,
    send,
    stopping: stoppingMessages.signal,
  });
  // Listens from here on, so that what recovery finds is told too; sends once the server listens.
  const messages = messageQueue({
    turn: channelTurn,
    repos,
    secrets,
    licence,
    events,
    audit,
    links,
    clock,
    newId: randomUUID,
    send,
    publicUrl,
    stopping: stoppingMessages,
    onError,
  });
  if (!(await auth.hasPassword())) log("no admin password yet: run `baton init` so you can sign in");

  await browsers.recover();
  await runs.recover();
  // Re-read automation files in the background, so their details match this version of baton.
  void automations.reloadAll((name, e) => log(`automation ${name} didn't load: ${(e as Error).message}`));
  await catalog.purgeExpired();
  await purgeRuns();

  // One check at a time: a slow check is skipped over, never run twice in parallel.
  let checking = false;
  const sweepTimer = setInterval(() => {
    if (checking) return;
    checking = true;
    browsers
      .sweep()
      .then(() => runs.tick())
      .then(() => runs.schedule())
      // A licence ends with time, not with a request.
      .then(() => auth.recheck())
      .then(() => links.recheck())
      .catch((e: unknown) => onError("checking browsers", e))
      .finally(() => {
        checking = false;
      });
  }, sweepIntervalMs);
  const purgeTimer = setInterval(
    () =>
      void catalog
        .purgeExpired()
        .then(purgeRuns)
        .catch((e: unknown) => onError("purging old data", e)),
    DAY_MS,
  );

  const remoteApi = async (outside: boolean) => {
    const s = await settings();
    return s.remoteApi && (!outside || s.remoteApiFromInternet);
  };
  const hub = liveHub({
    browsers,
    uploadsDir: paths.uploads,
    downloadFolders: downloads,
    downloadsDir: async (name) => {
      const profile = await repos.profiles.byName(name);
      if (!profile) throw new ApiError("not_found", `no profile named ${name}`);
      return paths.downloadDir(profile.id);
    },
    onError,
    ownerOf: runs.tabOwner,
    claims: { find: runs.heldRun, lost: runs.holdLost, heldBy: runs.heldBy },
  });
  const mcp = mcpRoute({
    auth,
    remoteApi,
    enabled: async () => (await settings()).mcpOverNetwork,
    events,
    // Baton gives it back, whatever ended the session.
    release: (runId, claimId) => asActor(SYSTEM, () => runs.release(runId, claimId)),
    now: () => clock.now().getTime(),
  });
  const mcpTimer = setInterval(() => void mcp.sweep().catch((e: unknown) => onError("ending MCP sessions", e)), MCP_SWEEP_MS);
  // Filled in while the API is built (the WebSocket helper needs the app); used once the HTTP server exists.
  const websockets: { inject?: ReturnType<typeof createNodeWebSocket>["injectWebSocket"] } = {};
  const api = createApi(
    {
      auth,
      users,
      catalog,
      browsers,
      automations,
      runs,
      stats,
      hooks,
      secrets,
      licence,
      audit,
      links,
      channels,
      machine,
      now: () => clock.now().getTime(),
      displayInfo: () => platform.displayInfo(),
      disk: diskUsage({ paths, clock }),
      maxBrowsers: async () => (await settings()).maxBrowsers,
      remoteApi,
      remoteAddress: (c) => getConnInfo(c).remote.address,
      sourceConfig: { trustedProxies, publicUrl, machineNames: [hostname()] },
      signIn: signInGuard({ limits: signInLimits(clock), events, audit, knownUser: async (n) => (await repos.users.byName(n))?.name }),
      onError: (e) => onError("handling a request", e),
    },
    (app) => {
      const ws = createNodeWebSocket({ app });
      websockets.inject = ws.injectWebSocket;
      ws.wss.options.maxPayload = LIVE_MAX_MESSAGE_BYTES; // the library's own limit is 100 MB
      addLiveRoute(app, { auth, links, hub, upgradeWebSocket: ws.upgradeWebSocket, remoteApi, audit });
      mcp.add(app);
    },
  );
  addWebUi(api, webRoot);
  const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const s = serve({ fetch: api.fetch, hostname: host, port }, () => resolve(s));
    s.once("error", reject);
  });
  websockets.inject?.(server);
  const localSocket = platform.localAddress(paths);
  const local = await listenOnSocket(api, localSocket).catch((e: unknown) => {
    server.close();
    throw e;
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the server has no TCP address");
  const url = `http://${address.family === "IPv6" ? `[${address.address}]` : address.address}:${address.port}`;
  listening = url;
  messages.start();
  log(`listening on ${url} for the web UI, and on ${localSocket} for the CLI (data in ${home})`);

  return {
    url,
    async stop() {
      const stopAt = iso(clock.now());
      clearInterval(sweepTimer);
      clearInterval(purgeTimer);
      clearInterval(mcpTimer);
      // While the runs can still be given back.
      await mcp.close();
      browsers.beginStop();
      runs.detachAll();
      if (closeBrowsersOnStop) await browsers.closeAll("server stopping");
      await runs.drain();
      // What the drain brought is queued by now; what is being sent is cut off and sent after the next start.
      await messages.stop();
      await stats.onCleanStop(stopAt);
      downloads.stop();
      await hookRuns.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await local.close();
      // Such as the end of a live view that the stop closed.
      await audit.settled();
      await store.close();
    },
  };
}
