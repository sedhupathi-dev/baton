import {
  ApiError,
  type Browser,
  effectiveGlobal,
  type GlobalSettings,
  type Holder,
  type MachineLoad,
  type OpenedBrowser,
  type OverLimit,
  resolveScoped,
  scopedValues,
} from "@baton/shared";
import { SYSTEM } from "../audit/actor.ts";
import type { AuditLog } from "../audit/log.ts";
import { addMinutes, type Clock, iso, minutesSince } from "../clock.ts";
import type { HomePaths } from "../config/home.ts";
import type { EventBus } from "../events/bus.ts";
import { keyedLock } from "../lock.ts";
import type { SecretIdentity } from "../secrets/service.ts";
import type { BrowserRecord, ProfileRecord, Repos } from "../store/repos/index.ts";
import { type AdmissionRequest, admit } from "./admission.ts";
import type { Display } from "./display.ts";
import type { Launcher } from "./launcher.ts";
import type { ProcessControl } from "./processes.ts";
import type { ProfileFiles } from "./profile-files.ts";
import { type ProxyPlan, proxyPlan } from "./proxy.ts";
import type { ProxyLogin } from "./proxy-sign-in.ts";

export type BrowserManagerDeps = {
  repos: Pick<Repos, "browsers" | "profiles" | "groups" | "settings">;
  processes: ProcessControl;
  launcher: Launcher;
  display: Display;
  profileFiles: ProfileFiles;
  ping: (port: number) => Promise<boolean>;
  /** Asks the browser to close itself (so it saves cookies); true when it accepted. */
  closeCleanly: (port: number) => Promise<boolean>;
  events: EventBus;
  audit: Pick<AuditLog, "record">;
  clock: Clock;
  paths: Pick<HomePaths, "profileDir" | "downloadDir">;
  /** The value of a secret as it applies to a profile; null when there's none. Throws when it can't be read. */
  proxySecret?: (name: string, profile: string) => Promise<string | null>;
  /** Which secret that is and when it was set, without its value; null when there's none. */
  proxySecretIdentity?: (name: string, profile: string) => Promise<SecretIdentity | null>;
  /** Gives a newly opened browser the proxy's name and password; throws when it can't be used. */
  signInToProxy?: (port: number, login: ProxyLogin) => Promise<void>;
  /** Sets up browser-level download tracking before the newly opened browser is returned to callers. */
  claimDownloads?: (port: number, dir: string) => Promise<void>;
  /** Drops download tracking after a browser process is gone or its setup fails. */
  forgetDownloads?: (port: number) => void;
  machine: () => Promise<MachineLoad | null>;
  newId: () => string;
  /** Called after a browser opened (the watchdog is started from here). */
  onOpened?: () => void;
  onError?: (context: string, error: unknown) => void;
};

/** Pings a browser may miss in a row before it counts as hung. */
export const MAX_MISSED_PINGS = 3;
/** How long a browser gets to close itself before its processes are signalled. */
const CLEAN_EXIT_MS = 15_000;
/** Per-browser clean-close budget during a server stop (fits inside default container stop grace periods). */
const STOP_CLOSE_MS = 8_000;
/** A browser still `starting` after this long was being launched when a server stopped. */
const STALE_START_MIN = 2;

/**
 * Owns every browser: opening (within the limit), holders, idle close, health checks, the watchdog lease, and
 * recovery after a restart. All changes to one profile's browser happen one at a time.
 */
export function browserManager(deps: BrowserManagerDeps) {
  const { repos, processes, events, clock } = deps;

  /** One operation on a profile's browser at a time. */
  const withLock = keyedLock();
  let stopping = false;
  /**
   * Which secret each proxied browser signed in to its proxy with (`""`: none), by profile. Only in memory: after a
   * server restart it isn't known.
   */
  const signedInWith = new Map<string, { pid: number; secret: string }>();

  const globalSettings = async (): Promise<GlobalSettings> => effectiveGlobal(await repos.settings.getGlobal());

  async function requireProfile(name: string): Promise<ProfileRecord> {
    const profile = await repos.profiles.byName(name);
    if (!profile) throw new ApiError("not_found", `no profile named ${name}`);
    return profile;
  }

  async function scopedFor(profile: ProfileRecord) {
    const group = await repos.groups.byId(profile.groupId);
    return scopedValues(resolveScoped(await repos.settings.getGlobal(), group?.settings ?? {}, profile.settings));
  }
  type Scoped = Awaited<ReturnType<typeof scopedFor>>;

  /**
   * The profile as it is now. Read with its lock held: waiting for the lock can take as long as a browser takes to
   * close, and a proxy saved or a move to another group in that time must count.
   */
  async function profileNow(profileId: string): Promise<ProfileRecord> {
    const profile = await repos.profiles.byId(profileId);
    if (!profile) throw new ApiError("not_found", `no profile with id ${profileId}`);
    return profile;
  }

  const planFor = ({ proxy, proxyBypass }: Scoped): ProxyPlan | null => (proxy === null ? null : proxyPlan(proxy, proxyBypass));

  /** Names a proxy secret as it is now: which one and when it was set. */
  async function secretNow(
    profile: ProfileRecord,
    name: string | null,
  ): Promise<{ key: string; name: string; identity: SecretIdentity } | null> {
    if (name === null) return null;
    const identity = await deps.proxySecretIdentity?.(name, profile.name);
    if (!identity) return null;
    return { key: `${identity.scope}/${name}/${identity.updatedAt}`, name, identity };
  }

  /** Whether a proxied browser signed in with something else than it would now, or that isn't known. */
  async function signInIsOld(profile: ProfileRecord, pid: number, proxySecret: string | null): Promise<boolean> {
    const used = signedInWith.get(profile.id);
    if (used?.pid !== pid) return true;
    // A secret that's gone differs too: opening again then says why it can't.
    const now = proxySecret === null ? "" : ((await secretNow(profile, proxySecret))?.key ?? null);
    return used.secret !== now;
  }

  /**
   * How an open browser differs from the profile's proxy settings as they are now: it goes out directly though there's
   * a proxy, or it has an earlier proxy, bypass list or password. Null when it's current. A proxy that the browser
   * command added by itself, to a profile without one, is left to it.
   */
  async function outdated(profile: ProfileRecord, pid: number): Promise<"direct" | "earlier" | null> {
    const scoped = await scopedFor(profile);
    const applied = await processes.proxyOf(pid);
    const wanted = planFor(scoped);
    if (!wanted) return applied?.fromBaton ? "earlier" : null;
    if (!applied) return "direct";
    if (applied.server !== wanted.server || applied.bypass !== wanted.bypass) return "earlier";
    return (await signInIsOld(profile, pid, scoped.proxySecret)) ? "earlier" : null;
  }

  const openedDirectly = (name: string) =>
    new ApiError("conflict", `the browser of ${name} was opened without its proxy; close it and open it again`);
  const openedEarlier = (name: string) =>
    new ApiError("conflict", `the browser of ${name} may not have the profile's current proxy and password; close it and open it again`);

  /** The name and password for the profile's proxy, or null when it asks for none. */
  async function loginFor(profile: ProfileRecord, plan: ProxyPlan, proxySecret: string | null): Promise<ProxyLogin | null> {
    if (proxySecret === null) return null;
    if (plan.address.scheme === "socks5") throw new Error("Chrome can't give a name and password to a SOCKS5 proxy");
    const value = await deps.proxySecret?.(proxySecret, profile.name);
    if (value === undefined || value === null) throw new Error("the secret with the proxy's password doesn't exist for this profile");
    const colon = value.indexOf(":");
    if (colon < 1) throw new Error("the secret with the proxy's password must be `name:password`");
    if (!deps.signInToProxy) throw new Error("this server can't sign in to a proxy");
    return { address: plan.address, username: value.slice(0, colon), password: value.slice(colon + 1) };
  }

  const toBrowser = async (r: BrowserRecord, name: string): Promise<Browser> => {
    const proxy = r.pid === null ? null : await processes.proxyOf(r.pid);
    return {
      ...(proxy ? { proxy: proxy.server } : {}),
      profile: name,
      state: r.state,
      pid: r.pid,
      port: r.port,
      display: r.display,
      openedAt: r.openedAt,
      overLimit: r.overLimit,
      holders: r.holders,
      idleSince: r.idleSince,
    };
  };

  async function nameOf(profileId: string): Promise<string> {
    return (await repos.profiles.byId(profileId))?.name ?? profileId;
  }

  /** Waits up to `ms` for the process to exit; true when it did. */
  async function exited(pid: number, ms: number): Promise<boolean> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (!(await processes.isAlive(pid))) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return !(await processes.isAlive(pid));
  }

  /**
   * Stops the browser, cleans its folder and forgets it. A browser that still answers is asked to close itself
   * first (it saves cookies and logins); signals to its process group are the fallback.
   */
  async function shutDown(
    record: BrowserRecord,
    name: string,
    type: "browser.closed" | "browser.gone",
    reason: string,
    gracefully = true,
    cleanExitMs = CLEAN_EXIT_MS,
  ) {
    await repos.browsers.put({ ...record, state: "closing" });
    if (record.pid !== null) {
      const asked = gracefully && record.port !== null && (await deps.closeCleanly(record.port));
      if (!asked || !(await exited(record.pid, cleanExitMs))) await processes.killGroup(record.pid);
    }
    if (record.port !== null) deps.forgetDownloads?.(record.port);
    await deps.profileFiles.cleanStale(deps.paths.profileDir(record.profileId));
    signedInWith.delete(record.profileId);
    await repos.browsers.delete(record.profileId);
    await events.emit(type, name, { reason, pid: record.pid });
  }

  function manualHolder(now: Date): Holder {
    return { id: deps.newId(), kind: "manual", since: iso(now), lastActiveAt: iso(now) };
  }

  /**
   * Opens the profile's browser for `holder`, or adds the holder to the one already open. Call with the profile's lock
   * held.
   */
  async function acquire(profileId: string, holder: Holder, request: AdmissionRequest): Promise<BrowserRecord> {
    if (stopping) throw new ApiError("conflict", "baton is stopping; cannot open a browser");
    let profile = await profileNow(profileId);
    const name = profile.name;
    const now = clock.now();
    let existing = await repos.browsers.get(profile.id);
    if (existing?.state === "closing") throw new ApiError("conflict", `the browser of ${name} is closing; try again in a moment`);
    // A browser opened with other proxy settings than the profile's now: one nobody holds is opened again, and one
    // that goes out directly is never handed to anyone new.
    if (existing?.state === "open" && existing.pid !== null) {
      const state = await outdated(profile, existing.pid);
      if (state && existing.holders.length === 0) {
        await shutDown(existing, name, "browser.closed", "to open it again with its proxy settings");
        existing = undefined;
        profile = await profileNow(profileId); // closing took a while
      } else if (state === "direct") throw openedDirectly(name);
    }
    if (existing) {
      const joined = { ...existing, holders: [...existing.holders, holder], idleSince: null };
      await repos.browsers.put(joined);
      return joined;
    }

    const all = await repos.browsers.list();
    const global = await globalSettings();
    const decision = admit(request, all.length, global.maxBrowsers);
    if (!decision.ok) {
      const details: OverLimit = {
        open: decision.open,
        max: decision.max,
        browsers: await Promise.all(all.map((b) => nameOf(b.profileId))),
        machine: await deps.machine().catch(() => null),
      };
      throw new ApiError("over_limit", `all ${decision.max} browsers are in use; open anyway with overLimit`, details);
    }

    const starting: BrowserRecord = {
      profileId: profile.id,
      state: "starting",
      pid: null,
      port: null,
      display: null,
      openedAt: iso(now),
      overLimit: decision.overLimit,
      holders: [holder],
      idleSince: null,
      leaseUntil: iso(addMinutes(now, global.orphanCloseMin)),
      missedPings: 0,
    };
    // Recorded before launching, so a server that dies mid-launch leaves a row the next start can clean up.
    await repos.browsers.put(starting);
    let launched: { pid: number; port: number; dir: string } | null = null;
    try {
      // Before anything starts: a proxy that can't be used means no browser, never a direct one.
      // Read once: the proxy and the secret whose password it gets have to be from the same moment.
      const scoped = await scopedFor(profile);
      const proxy = planFor(scoped);
      // Looked up before the value is: one set in between then counts as changed, and the browser is opened again.
      const secret = proxy && (await secretNow(profile, scoped.proxySecret));
      const login = proxy && (await loginFor(profile, proxy, scoped.proxySecret));
      const dir = deps.paths.profileDir(profile.id);
      await deps.profileFiles.prepare(dir);
      await deps.profileFiles.emptyDownloads(deps.paths.downloadDir(profile.id));
      const screen = await deps.display.ensure(global.displayMode, all.find((b) => b.display !== null)?.display ?? null);
      const { pid, port } = await deps.launcher.launch({
        executable: global.browserExecutable,
        profileDir: dir,
        windowSize: scoped.windowSize,
        screen,
        ...(proxy ? { extraArgs: proxy.args } : {}),
      });
      launched = { pid, port, dir };
      // Before the password goes anywhere: the browser command must not have put a proxy of its own in place of this one.
      if (proxy) {
        const used = await processes.proxyOf(pid);
        if (used?.server !== proxy.server || used.bypass !== proxy.bypass)
          throw new Error("the browser command sets its own proxy, so the profile's can't be used; take it out of the command");
      }
      if (proxy && login) {
        if (!secret) throw new Error("the secret with the proxy's password changed while the browser was opening; try again");
        const { scope, scopeName } = secret.identity;
        // Baton's own doing, whoever asked for the browser. Without the entry the password isn't sent.
        await deps.audit.record({
          action: "secret.use",
          target: secret.name,
          by: SYSTEM,
          data: { scope, profile: name, proxy: proxy.server },
        });
        const where = scopeName !== null ? { [scope]: scopeName } : {};
        await events.emit("secret.used", secret.name, { scope, ...where, profile: name, proxy: proxy.server });
        await deps.signInToProxy?.(port, login);
      }
      await deps.claimDownloads?.(port, deps.paths.downloadDir(profile.id));
      const display = screen.kind === "xvfb" ? screen.display : null;
      const opened: BrowserRecord = { ...starting, state: "open", pid, port, display };
      await repos.browsers.put(opened);
      if (proxy) signedInWith.set(profile.id, { pid, secret: secret?.key ?? "" });
      await events.emit("browser.opened", name, { pid, overLimit: decision.overLimit, for: holder.kind });
      deps.onOpened?.();
      return opened;
    } catch (e) {
      if (launched) {
        await processes
          .killGroup(launched.pid)
          .catch((cleanupError: unknown) => deps.onError?.("stopping a browser that couldn't be set up", cleanupError));
        deps.forgetDownloads?.(launched.port);
        await deps.profileFiles
          .cleanStale(launched.dir)
          .catch((cleanupError: unknown) => deps.onError?.("cleaning up a browser that couldn't be set up", cleanupError));
      }
      await repos.browsers.delete(profile.id);
      const message = (e as Error).message;
      await events.emit("browser.launch_failed", name, { error: message });
      throw new ApiError("internal", `could not open the browser of ${name}: ${message}`);
    }
  }

  async function open(name: string, { overLimit = false }: { overLimit?: boolean } = {}): Promise<OpenedBrowser> {
    const { id } = await requireProfile(name);
    return withLock(id, async () => {
      const holder = manualHolder(clock.now());
      const record = await acquire(id, holder, { kind: "manual", overLimit });
      return { browser: await toBrowser(record, name), holderId: holder.id };
    });
  }

  /**
   * Holds the profile's browser for a run (holder id = run id), opening it if needed. Only below the limit:
   * `409 over_limit` otherwise (the run queue checks first). Returns the CDP port.
   */
  async function holdForRun(profileId: string, runId: string): Promise<number> {
    return withLock(profileId, async () => {
      const now = iso(clock.now());
      const existing = await repos.browsers.get(profileId);
      const held = existing?.holders.find((h) => h.id === runId);
      const record =
        existing && held ? existing : await acquire(profileId, { id: runId, kind: "run", since: now, lastActiveAt: now }, { kind: "run" });
      if (record.port === null) throw new ApiError("internal", `the browser of ${await nameOf(profileId)} has no debugging port`);
      return record.port;
    });
  }

  /** Lets go of one hold (a run ending). The browser then closes when idle, as usual. */
  async function release(profileId: string, holderId: string): Promise<void> {
    await withLock(profileId, async () => {
      const record = await repos.browsers.get(profileId);
      if (!record?.holders.some((h) => h.id === holderId)) return;
      const holders = record.holders.filter((h) => h.id !== holderId);
      await repos.browsers.put({ ...record, holders, idleSince: holders.length === 0 ? iso(clock.now()) : null });
    });
  }

  /** Whether the profile's open browser goes through a proxy. */
  async function isProxied(profileId: string): Promise<boolean> {
    const pid = (await repos.browsers.get(profileId))?.pid;
    return pid !== undefined && pid !== null && (await processes.proxyOf(pid)) !== null;
  }

  /** The CDP port of the profile's open browser, or null. */
  async function portOf(profileId: string): Promise<number | null> {
    const record = await repos.browsers.get(profileId);
    return record?.state === "open" ? record.port : null;
  }

  /** Adds a manual hold to a browser that's already open (never launches one). */
  async function join(name: string): Promise<string> {
    const { id } = await requireProfile(name);
    return withLock(id, async () => {
      const profile = await profileNow(id);
      const record = await repos.browsers.get(id);
      if (record?.state !== "open") throw new ApiError("not_found", `the browser of ${name} isn't open; open it first`);
      // As in `acquire`, nobody gets an idle browser that isn't current: a run would then join it as it is. A held one
      // may still be watched: a waiting run holds it, and somebody has to be able to solve that run.
      if (record.holders.length === 0 && record.pid !== null) {
        const state = await outdated(profile, record.pid);
        if (state) throw state === "direct" ? openedDirectly(name) : openedEarlier(name);
      }
      const holder = manualHolder(clock.now());
      await repos.browsers.put({ ...record, holders: [...record.holders, holder], idleSince: null });
      return holder.id;
    });
  }

  async function touch(name: string, holderId: string): Promise<Browser> {
    const profile = await requireProfile(name);
    return withLock(profile.id, async () => {
      const record = await repos.browsers.get(profile.id);
      const holder = record?.holders.find((h) => h.id === holderId);
      if (!record || !holder) throw new ApiError("not_found", `${name} has no hold ${holderId}; open the browser again`);
      const updated = { ...record, holders: record.holders.map((h) => (h.id === holderId ? { ...h, lastActiveAt: iso(clock.now()) } : h)) };
      await repos.browsers.put(updated);
      return toBrowser(updated, name);
    });
  }

  async function close(
    name: string,
    { force = false, reason = "closed on request", onlyIfIdle = false }: { force?: boolean; reason?: string; onlyIfIdle?: boolean } = {},
  ): Promise<void> {
    const profile = await requireProfile(name);
    await withLock(profile.id, async () => {
      const record = await repos.browsers.get(profile.id);
      if (!record) throw new ApiError("not_found", `the browser of ${name} isn't open`);
      if (onlyIfIdle && record.holders.length > 0) throw new ApiError("conflict", `the browser of ${name} is in use`);
      if (!force && record.holders.some((h) => h.kind === "run")) {
        throw new ApiError("conflict", `a run is using the browser of ${name}; close it with force to stop the run's browser anyway`);
      }
      await shutDown(record, name, "browser.closed", reason);
    });
  }

  async function list(): Promise<Browser[]> {
    const records = await repos.browsers.list();
    return Promise.all(records.map(async (r) => toBrowser(r, await nameOf(r.profileId))));
  }

  async function isOpen(profileId: string): Promise<boolean> {
    return (await repos.browsers.get(profileId)) !== undefined;
  }

  /** Kills baton Chromes that have no record (e.g. a launch the server never finished recording). */
  async function killOrphans(): Promise<void> {
    const known = new Set((await repos.browsers.list()).map((r) => deps.paths.profileDir(r.profileId)));
    for (const p of await processes.listOurBrowsers()) {
      if (known.has(p.profileDir)) continue;
      await processes.killGroup(p.pid);
      await deps.profileFiles.cleanStale(p.profileDir);
      await events.emit("browser.orphan_killed", null, { pid: p.pid, profileDir: p.profileDir, reason: "no record of this browser" });
    }
  }

  /** One health and idle check of one browser. */
  async function checkOne(record: BrowserRecord, global: GlobalSettings): Promise<void> {
    const name = await nameOf(record.profileId);
    const now = clock.now();
    if (record.state === "starting") {
      if (minutesSince(record.openedAt, now) > STALE_START_MIN)
        await shutDown(record, name, "browser.gone", "it never finished starting", false);
      return;
    }
    if (record.state !== "open") return;
    if (record.pid === null || !(await processes.isAlive(record.pid))) {
      await shutDown(record, name, "browser.gone", "the browser process exited", false);
      return;
    }
    const answered = record.port !== null && (await deps.ping(record.port));
    const missedPings = answered ? 0 : record.missedPings + 1;
    if (missedPings >= MAX_MISSED_PINGS) {
      await shutDown(record, name, "browser.gone", `it stopped answering (${missedPings} checks in a row)`, false);
      return;
    }

    const holders = record.holders.filter((h) => h.kind !== "manual" || minutesSince(h.lastActiveAt, now) < global.manualIdleMin);
    const manualExpired = holders.length < record.holders.length;
    if (holders.length === 0 && manualExpired) {
      await shutDown(record, name, "browser.closed", `nobody used it for ${global.manualIdleMin} minutes`);
      return;
    }
    const idleSince = holders.length === 0 ? (record.idleSince ?? iso(now)) : null;
    if (idleSince !== null) {
      const profile = await repos.profiles.byId(record.profileId);
      const idleCloseMin = profile ? (await scopedFor(profile)).idleCloseMin : global.idleCloseMin;
      if (minutesSince(idleSince, now) >= idleCloseMin) {
        await shutDown(record, name, "browser.closed", `idle for ${idleCloseMin} minutes`);
        return;
      }
    }
    await repos.browsers.put({ ...record, missedPings, holders, idleSince });
  }

  /**
   * The periodic check (every 30 s): dead, hung and idle browsers, expired manual holds, orphans, and the lease
   * renewal that keeps the watchdog from closing browsers while the server runs.
   */
  async function sweep(): Promise<void> {
    const global = await globalSettings();
    for (const record of await repos.browsers.list()) {
      try {
        await withLock(record.profileId, async () => {
          const fresh = await repos.browsers.get(record.profileId);
          if (fresh) await checkOne(fresh, global);
        });
      } catch (e) {
        deps.onError?.(`checking the browser of profile ${record.profileId}`, e);
      }
    }
    await killOrphans().catch((e: unknown) => deps.onError?.("looking for orphaned browsers", e));
    await repos.browsers.renewLeases(iso(addMinutes(clock.now(), global.orphanCloseMin)));
  }

  /** At start: reattach to browsers that survived, forget the ones that didn't (restart or power cut). */
  async function recover(): Promise<void> {
    const global = await globalSettings();
    for (const record of await repos.browsers.list()) {
      const name = await nameOf(record.profileId);
      const dir = deps.paths.profileDir(record.profileId);
      const alive =
        record.state === "open" &&
        record.pid !== null &&
        record.port !== null &&
        (await processes.isOurBrowser(record.pid, record.port, dir));
      if (alive) {
        await repos.browsers.put({ ...record, missedPings: 0, leaseUntil: iso(addMinutes(clock.now(), global.orphanCloseMin)) });
        await events.emit("browser.reattached", name, { pid: record.pid });
        continue;
      }
      if (
        record.pid !== null &&
        (await processes.isAlive(record.pid)) &&
        record.port !== null &&
        (await processes.isOurBrowser(record.pid, record.port, dir))
      ) {
        await processes.killGroup(record.pid);
      }
      await deps.profileFiles.cleanStale(dir);
      await repos.browsers.delete(record.profileId);
      await events.emit("browser.gone", name, { reason: "not running after the server started again", pid: record.pid });
    }
    await killOrphans();
    if ((await repos.browsers.list()).length > 0) deps.onOpened?.();
  }

  /** Marks the manager as stopping so no new browsers can open while the server shuts down. */
  function beginStop(): void {
    stopping = true;
  }

  /** Cleanly closes every open browser so Chrome flushes cookies before a container exits. */
  async function closeAll(reason = "server stopping", cleanExitMs = STOP_CLOSE_MS): Promise<void> {
    stopping = true;
    const records = await repos.browsers.list();
    await Promise.all(
      records.map(async (record) => {
        try {
          await withLock(record.profileId, async () => {
            const fresh = await repos.browsers.get(record.profileId);
            if (!fresh) return;
            await shutDown(fresh, await nameOf(fresh.profileId), "browser.closed", reason, true, cleanExitMs);
          });
        } catch (e) {
          deps.onError?.(`closing the browser of profile ${record.profileId} on stop`, e);
        }
      }),
    );
  }

  return { open, join, touch, close, beginStop, closeAll, list, isOpen, holdForRun, release, portOf, isProxied, sweep, recover };
}
export type BrowserManager = ReturnType<typeof browserManager>;
