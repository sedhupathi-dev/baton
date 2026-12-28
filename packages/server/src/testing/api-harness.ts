import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Client, createClient, effectiveGlobal } from "@baton/shared";
import type { Context, Hono } from "hono";
import { asActor, SYSTEM } from "../audit/actor.ts";
import { auditLog } from "../audit/log.ts";
import { signInLimits } from "../auth/limits.ts";
import { type AuthService, authService } from "../auth/service.ts";
import { signInGuard } from "../auth/sign-in.ts";
import { usersService } from "../auth/users.ts";
import { browserManager } from "../browser/manager.ts";
import type { ProxyLogin } from "../browser/proxy-sign-in.ts";
import { catalogService } from "../catalog.ts";
import { messageQueue } from "../channels/queue.ts";
import type { Destination } from "../channels/send.ts";
import { channelsService } from "../channels/service.ts";
import type { Message } from "../channels/text.ts";
import { homePaths } from "../config/home.ts";
import { eventBus } from "../events/bus.ts";
import { hooksService } from "../hooks/service.ts";
import { createApi } from "../http/api.ts";
import { mcpRoute } from "../http/mcp-route.ts";
import type { SourceConfig } from "../http/request-source.ts";
import { LOCAL_ENV } from "../http/web-auth.ts";
import type { LicencePublicKey } from "../licence/format.ts";
import { licenceService } from "../licence/service.ts";
import { type LinksService, linksService } from "../links/service.ts";
import { keyedLock } from "../lock.ts";
import { automationsService } from "../runs/automations.ts";
import { runsService } from "../runs/service.ts";
import { statsService } from "../runs/stats.ts";
import { createKeyManager } from "../secrets/key.ts";
import { secretsService } from "../secrets/service.ts";
import { diskUsage } from "../storage/usage.ts";
import { openStore } from "../store/db.ts";
import { createRepos } from "../store/repos/index.ts";
import { scopedSettingsOf } from "../store/scoped.ts";
import { fakeOs } from "./fake-os.ts";
import { fakeRunProcesses } from "./fake-runs.ts";
import { testLicenceKeys } from "./licence-keys.ts";

export { sampleInfo } from "./fake-runs.ts";
export { testLicenceKeys } from "./licence-keys.ts";
export { mailServer, readMail, testCertificate } from "./mail-server.ts";
export { webServer } from "./web-server.ts";

export const TEST_PASSWORD = "a long password";

/** The real API with real services on an in-memory database and a pretend OS; requests run in-process. */
export async function apiHarness({
  remoteAddress,
  sourceConfig,
  onError = (context, e) => {
    throw new Error(`${context}: ${(e as Error).message}`);
  },
  pageTimeoutMs,
  pageIdleMs,
  pageCloseGraceMs = 50,
  secretKey,
  licenceKeys,
  extra,
  home,
}: {
  remoteAddress?: (c: Context) => string | undefined;
  sourceConfig?: SourceConfig;
  /** What the runs service reports; a test that expects none fails on one. */
  onError?: (context: string, e: unknown) => void;
  pageTimeoutMs?: number;
  pageIdleMs?: number;
  pageCloseGraceMs?: number;
  secretKey?: string;
  /** A folder to keep the database file in; a second harness on it is the server after a restart. */
  home?: string;
  licenceKeys?: LicencePublicKey[];
  extra?: (app: Hono, deps: { auth: AuthService; links: LinksService; remoteApi: (outside: boolean) => Promise<boolean> }) => void;
} = {}) {
  const dir = home ?? (await mkdtemp(join(tmpdir(), "baton-api-")));
  const paths = homePaths(dir);
  const store = await openStore(home ? join(home, "baton.db") : ":memory:");
  const repos = createRepos(store.db);
  let now = new Date("2026-11-22T10:00:00.000Z");
  const clock = { now: () => now };
  const events = eventBus(repos, clock);
  const os = fakeOs(`${paths.profiles}/`);
  let n = 0;
  const newId = () => `id${++n}`;
  const machine = async () => ({
    cpus: 4,
    load1: 0.5,
    load5: 0.4,
    load15: 0.3,
    cpuPercent: 12,
    memoryTotalMb: 8000,
    memoryAvailableMb: 6000,
  });
  const audit = auditLog({ db: store.db, clock, mask: () => secrets.maskerForAudit(), onError });
  const browsers = browserManager({
    repos,
    processes: os.processes,
    launcher: os.launcher,
    display: { ensure: async () => ({ kind: "xvfb", display: 99 }) },
    profileFiles: { prepare: async () => {}, cleanStale: async () => {}, emptyDownloads: async () => {} },
    ping: async () => true,
    closeCleanly: async () => false,
    events,
    audit,
    clock,
    paths,
    machine,
    newId,
    proxySecret: async (name, profile) => (await secrets.resolve(name, profile))?.value ?? null,
    proxySecretIdentity: (name, profile) => secrets.identify(name, profile),
    signInToProxy: async (port, login) => {
      if (proxyFailure !== null) throw new Error(proxyFailure);
      signIns.push({ port, login });
    },
  });
  const signIns: { port: number; login: ProxyLogin }[] = [];
  let proxyFailure: string | null = null;
  const runProcesses = fakeRunProcesses();
  const closedTabs: string[] = [];
  const automations = automationsService({ repos, processes: runProcesses.launcher, events, clock, audit });
  const stats = statsService({ repos, clock, onError });
  const keyManager = createKeyManager({ keyFile: paths.secretKey, envKey: secretKey });
  const secrets = secretsService({ repos, keyManager, events, clock, newId, audit });
  const runs = runsService({
    repos,
    stats,
    browsers,
    processes: runProcesses.launcher,
    events,
    audit,
    secrets,
    clock,
    paths,
    newId,
    claimDownloads: async () => {},
    closeTab: async (_port, targetId) => {
      closedTabs.push(targetId);
    },
    onError,
    stopGraceMs: 50,
    solvedGraceMs: 50,
    ...(pageTimeoutMs !== undefined ? { pageTimeoutMs } : {}),
    ...(pageIdleMs !== undefined ? { pageIdleMs } : {}),
    pageCloseGraceMs,
    profileSettings: (profileId) => scopedSettingsOf(repos, profileId),
    newClaimId: () => `cl_${++n}`,
  });
  // There's no licence unless a test stores one (`licensed`, or its own keys through `licence.set`).
  const keys = testLicenceKeys();
  const licence = await licenceService({ home: dir, publicKeys: licenceKeys ?? keys.publicKeys, clock, events, audit });
  const auth = authService(repos, clock, licence, audit, async () => {
    const s = effectiveGlobal(await repos.settings.getGlobal());
    return { idleDays: s.sessionIdleDays, maxDays: s.sessionMaxDays };
  });
  const links = linksService({
    repos,
    audit,
    clock,
    licence,
    settings: async () => effectiveGlobal(await repos.settings.getGlobal()),
    base: () => "https://baton.example.com",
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
  await auth.setPassword(TEST_PASSWORD);
  /** What would have left for Slack, Teams or a mail server. */
  const sent: { to: Destination; message: Message }[] = [];
  const send = async (to: Destination, message: Message) => {
    sent.push({ to, message });
  };
  const stopping = new AbortController();
  const channelTurn = keyedLock();
  const messages = messageQueue({
    turn: channelTurn,
    repos,
    secrets,
    licence,
    events,
    audit,
    links,
    clock,
    newId,
    send,
    publicUrl: "https://baton.example.com",
    stopping,
    onError,
  });
  messages.start();
  const remoteApi = async (outside: boolean) => {
    const s = effectiveGlobal(await repos.settings.getGlobal());
    return s.remoteApi && (!outside || s.remoteApiFromInternet);
  };
  const mcp = mcpRoute({
    auth,
    remoteApi,
    enabled: async () => effectiveGlobal(await repos.settings.getGlobal()).mcpOverNetwork,
    events,
    release: (runId, claimId) => asActor(SYSTEM, () => runs.release(runId, claimId)),
    now: () => clock.now().getTime(),
  });
  const app = createApi(
    {
      auth,
      users,
      catalog: catalogService({ repos, browsers, events, clock, paths, newId, secrets, licence, audit }),
      browsers,
      automations,
      runs,
      stats,
      hooks: hooksService({ repos, clock, newId, audit }),
      secrets,
      licence,
      audit,
      links,
      channels: channelsService({ turn: channelTurn, repos, secrets, licence, audit, clock, newId, send, stopping: stopping.signal }),
      machine,
      now: () => clock.now().getTime(),
      displayInfo: () => ({ auto: "xvfb", available: { xvfb: true, window: false, headless: true } }),
      disk: diskUsage({ paths, clock }),
      maxBrowsers: async () => 2,
      remoteApi,
      signIn: signInGuard({ limits: signInLimits(clock), events, audit, knownUser: async (n) => (await repos.users.byName(n))?.name }),
      ...(sourceConfig ? { sourceConfig } : {}),
      onError: (e) => {
        throw e;
      },
      ...(remoteAddress ? { remoteAddress } : {}),
    },
    (a) => {
      mcp.add(a);
      extra?.(a, { auth, links, remoteApi });
    },
  );
  // In-process requests carry a test address header, so a remoteAddress hook can read it (default: this machine).
  // `client` and `anon` come in like the CLI on the baton machine (the local socket); `remote` over the network.
  const requester =
    (local: boolean): typeof fetch =>
    async (input, init) => {
      const headers = new Headers(init?.headers);
      if (!headers.has("x-test-ip")) headers.set("x-test-ip", "127.0.0.1");
      return app.request(String(input), { ...init, headers }, local ? LOCAL_ENV : undefined);
    };
  const appFetch = requester(true);
  const anon: Client = createClient({ url: "http://baton", fetch: appFetch });
  const { token } = await anon.call("tokens.create", { body: { name: home ? `test-${Date.now()}` : "test", password: TEST_PASSWORD } });
  const client: Client = createClient({ url: "http://baton", token, fetch: appFetch });
  /** The same token over the network: answered only while the remote API is on. */
  const remote: Client = createClient({ url: "http://baton", token, fetch: requester(false) });
  const remoteAnon: Client = createClient({ url: "http://baton", fetch: requester(false) });
  return {
    app,
    mcp,
    /** In-process requests as if over the local socket, and a token: what a CLI under test needs. */
    fetch: appFetch,
    token,
    anon,
    client,
    remote,
    remoteAnon,
    os,
    /** Sign-ins to a proxy the browsers made. */
    signIns,
    /** Makes every later sign-in fail with this; null lets them work again. */
    failProxySignIn: (message: string | null) => {
      proxyFailure = message;
    },
    dir,
    paths,
    repos,
    db: store.db,
    auth,
    users,
    licence,
    links,
    /** Stores a team licence, valid at the harness's time until 2027-11-01, with 14 days of grace. */
    licensed: (overrides: Parameters<typeof keys.licence>[0] = {}) => licence.set(keys.licence(overrides)),
    /** A client signed in with this token; over the network when `local` is false. */
    as: (bearer: string, { local = true } = {}): Client => createClient({ url: "http://baton", token: bearer, fetch: requester(local) }),
    events,
    /** Moves the harness's clock forward. */
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
    browsers,
    automations,
    runs,
    stats,
    secrets,
    audit,
    runProcesses,
    closedTabs,
    sent,
    /** Stops the server and keeps its folder. */
    async close() {
      await mcp.close();
      runs.detachAll();
      await messages.stop();
      await audit.settled();
      await store.close();
    },
    async cleanup() {
      await mcp.close();
      runs.detachAll();
      await messages.stop();
      await audit.settled();
      await store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
export type ApiHarness = Awaited<ReturnType<typeof apiHarness>>;
