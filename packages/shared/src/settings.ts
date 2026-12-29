import { z } from "zod";
import { SecretName } from "./api/secrets.ts";
import { parseBypassHost, parseProxy } from "./proxy.ts";

/** Refuses what `parse` throws on, with its message. */
const parsedBy = (parse: (text: string) => unknown) =>
  z
    .string()
    .max(300)
    .superRefine((text, ctx) => {
      try {
        parse(text);
      } catch (e) {
        ctx.addIssue({ code: "custom", message: (e as Error).message });
      }
    });
const ProxyUrl = parsedBy(parseProxy);

/**
 * What agent tokens may do with a profile. `none`: they don't see it or its runs. `fix`: they see its runs, and may
 * take over one that waits for help. `full`: they may also start and stop runs and open its browser themselves.
 */
export const AgentAccess = z.enum(["none", "fix", "full"]);
export type AgentAccess = z.infer<typeof AgentAccess>;

const About = z.string().trim().min(1).max(500);

/**
 * Settings that a group or a profile can override. Resolution: profile → group → global → default.
 */
export const ScopedSettings = z.strictObject({
  /** Minutes a browser stays open with nobody holding it. 0 = close at once. */
  idleCloseMin: z.int().min(0).max(1440),
  /** Browser window size, `width,height`. */
  windowSize: z.string().regex(/^\d{3,5},\d{3,5}$/, "use width,height in pixels, e.g. 1920,1080"),
  /** How many runs may share one profile. */
  runsPerProfile: z.enum(["one-at-a-time", "one-per-site", "unrestricted"]),
  /** Minutes a takeover may wait before the run is parked; null = never. */
  takeoverTimeoutMin: z.int().min(1).max(10_080).nullable(),
  /** Default priority of runs. Higher runs first. */
  defaultPriority: z.int().min(-100).max(100),
  /** CSS selectors of what pictures cover. Lower levels add to the ones above: leaving one out would uncover something. */
  redactSelectors: z.array(z.string().trim().min(1).max(500)).max(50),
  /** What agent tokens may do with the profile. */
  agentAccess: AgentAccess,
  /** What the profile is for, in words: agents choose by it. Null = nothing said. Groups and profiles only. */
  about: About.nullable(),
  /** The proxy the browser goes through (`http://host:port`, `https://`, `socks5://`); null = none. Groups and profiles only. */
  proxy: ProxyUrl.nullable(),
  /** Name of the secret holding the proxy's `name:password`; null = the proxy asks for none. Belongs to `proxy`. */
  proxySecret: SecretName.nullable(),
  /** Hosts the browser reaches without the proxy. Belongs to `proxy`. */
  proxyBypass: z.array(parsedBy(parseBypassHost)).max(50),
});
export type ScopedSettings = z.infer<typeof ScopedSettings>;
export type ScopedKey = keyof ScopedSettings;
export const SCOPED_KEYS = Object.keys(ScopedSettings.shape) as ScopedKey[];

export const ConcreteDisplayMode = z.enum(["xvfb", "window", "headless"]);
export type ConcreteDisplayMode = z.infer<typeof ConcreteDisplayMode>;

export const DisplayMode = z.enum(["auto", "xvfb", "window", "headless"]);
export type DisplayMode = z.infer<typeof DisplayMode>;

/** Settings that only exist globally. */
export const GlobalOnlySettings = z.strictObject({
  /** Most browsers open at the same time. Runs only start below it; a person may go over after being asked. */
  maxBrowsers: z.int().min(1).max(64),
  /** Where newly opened browsers draw: virtual screen (xvfb), normal desktop window, headless, or auto. */
  displayMode: DisplayMode,
  /** Chrome/Chromium to launch; null = find it on PATH. */
  browserExecutable: z.string().min(1).nullable(),
  /** Minutes without a server before the watchdog closes its browsers. */
  orphanCloseMin: z.int().min(1).max(1440),
  /** Minutes a manual browser session lasts with nobody using it. */
  manualIdleMin: z.int().min(1).max(1440),
  /** Days to keep events, run files, trashed profiles, uploads and downloads. */
  retentionDays: z.int().min(1).max(3650),
  /** Days to keep audit entries (see docs/audit.md). */
  auditDays: z.int().min(30).max(36_500),
  /**
   * Answer API calls with a token over the network (the CLI or scripts on another machine). Off: only the web UI
   * uses the port, and the CLI on the baton machine uses the local socket.
   */
  remoteApi: z.boolean(),
  /** Answer tokens from outside the local network too (through a trusted proxy). Needs `remoteApi` as well. */
  remoteApiFromInternet: z.boolean(),
  /** Answer MCP clients on `/api/mcp`, with agent tokens only. From other machines the two settings above apply too. */
  mcpOverNetwork: z.boolean(),
  /** Days a signed-in browser may go unused before it is signed out. From outside the LAN at most 7. */
  sessionIdleDays: z.int().min(1).max(3650),
  /** Days after signing in that a browser has to sign in again. From outside the LAN at most 30. */
  sessionMaxDays: z.int().min(1).max(3650),
  /** Minutes an agent's (or the CLI's) claim on a run lasts without a command; then the run waits for someone again. */
  claimIdleMin: z.int().min(1).max(1440),
  /** Minutes a takeover link can be used for after it was made. */
  linkMinutes: z.int().min(1).max(1440),
  /** A takeover link's button gives control of its run without signing in. */
  linksWithoutSignIn: z.boolean(),
  /** Absolute folder path agent tokens may upload files from; null = agent tokens cannot upload files. */
  agentUploadDir: z.string().min(1).nullable(),
});

/** The network settings of a group or profile; there's no global proxy. */
export const PROXY_KEYS = ["proxy", "proxySecret", "proxyBypass"] as const;
/** Scoped settings that have no global value. */
export const NOT_GLOBAL_KEYS = [...PROXY_KEYS, "about"] as const;
const globalScoped = ScopedSettings.omit({ proxy: true, proxySecret: true, proxyBypass: true, about: true });
export const GlobalSettings = z.strictObject({ ...GlobalOnlySettings.shape, ...globalScoped.shape });
export type GlobalSettings = z.infer<typeof GlobalSettings>;
export type GlobalKey = keyof GlobalSettings;

export const DEFAULT_SETTINGS: GlobalSettings = {
  maxBrowsers: 2,
  displayMode: "auto",
  browserExecutable: null,
  orphanCloseMin: 10,
  manualIdleMin: 30,
  retentionDays: 14,
  auditDays: 365,
  remoteApi: false,
  remoteApiFromInternet: false,
  mcpOverNetwork: false,
  sessionIdleDays: 30,
  sessionMaxDays: 90,
  claimIdleMin: 30,
  linkMinutes: 60,
  linksWithoutSignIn: false,
  agentUploadDir: null,
  idleCloseMin: 15,
  windowSize: "1920,1080",
  runsPerProfile: "one-per-site",
  takeoverTimeoutMin: 30,
  defaultPriority: 0,
  redactSelectors: [],
  agentAccess: "full",
};

/** What is stored per scope: only the keys that were set there. */
export const GlobalOverrides = GlobalSettings.partial();
export type GlobalOverrides = z.infer<typeof GlobalOverrides>;
export const ScopedOverrides = ScopedSettings.partial().extend({
  // Null is only what applies when nothing is set: there's no storing "none" over a group's proxy.
  proxy: ProxyUrl.optional(),
  proxySecret: SecretName.optional(),
  about: About.optional(),
});
export type ScopedOverrides = z.infer<typeof ScopedOverrides>;

/** A settings change: keys to set, and keys to remove so the next level's value applies again. */
export const settingsPatch = <S extends z.ZodObject>(overrides: S) =>
  z.strictObject({
    set: overrides.optional(),
    unset: z.array(z.enum(Object.keys(overrides.shape) as [string, ...string[]])).optional(),
  });

export type SettingSource = "profile" | "group" | "global" | "default";
export type Resolved<T> = { [K in keyof T]: { value: T[K]; source: SettingSource } };

type Resolution<T> = { value: T; source: SettingSource };

/** The first value that is set, from the most specific level down to the default. */
function firstSet<T>(fallback: T, global: T | undefined, group: T | undefined, profile: T | undefined): Resolution<T> {
  if (profile !== undefined) return { value: profile, source: "profile" };
  if (group !== undefined) return { value: group, source: "group" };
  if (global !== undefined) return { value: global, source: "global" };
  return { value: fallback, source: "default" };
}

/** Every level's entries together; the source is the most specific level that has one. */
function allOf(global: string[] = [], group: string[] = [], profile: string[] = []): Resolution<string[]> {
  const source = profile.length ? "profile" : group.length ? "group" : global.length ? "global" : "default";
  return { value: [...new Set([...global, ...group, ...profile])], source };
}

/** The settings that apply to a profile, and where each value comes from. */
export function resolveScoped(global: GlobalOverrides, group: ScopedOverrides, profile: ScopedOverrides = {}): Resolved<ScopedSettings> {
  const d = DEFAULT_SETTINGS;
  // The three belong together and come from one level: a profile with its own proxy must never send it the
  // password its group stored for another one.
  const [network, source]: [ScopedOverrides, SettingSource] =
    profile.proxy !== undefined ? [profile, "profile"] : group.proxy !== undefined ? [group, "group"] : [{}, "default"];
  return {
    proxy: { value: network.proxy ?? null, source },
    proxySecret: { value: network.proxySecret ?? null, source },
    proxyBypass: { value: network.proxyBypass ?? [], source },
    idleCloseMin: firstSet(d.idleCloseMin, global.idleCloseMin, group.idleCloseMin, profile.idleCloseMin),
    windowSize: firstSet(d.windowSize, global.windowSize, group.windowSize, profile.windowSize),
    runsPerProfile: firstSet(d.runsPerProfile, global.runsPerProfile, group.runsPerProfile, profile.runsPerProfile),
    takeoverTimeoutMin: firstSet(d.takeoverTimeoutMin, global.takeoverTimeoutMin, group.takeoverTimeoutMin, profile.takeoverTimeoutMin),
    defaultPriority: firstSet(d.defaultPriority, global.defaultPriority, group.defaultPriority, profile.defaultPriority),
    redactSelectors: allOf(global.redactSelectors, group.redactSelectors, profile.redactSelectors),
    agentAccess: firstSet(d.agentAccess, global.agentAccess, group.agentAccess, profile.agentAccess),
    about: firstSet<string | null>(null, undefined, group.about, profile.about),
  };
}

/** Global settings with defaults filled in (validated, so the result is exactly `GlobalSettings`). */
export const effectiveGlobal = (stored: GlobalOverrides): GlobalSettings =>
  GlobalSettings.parse({ ...DEFAULT_SETTINGS, ...Object.fromEntries(Object.entries(stored).filter(([, v]) => v !== undefined)) });

/** Values only, from a resolved set of scoped settings. */
export const scopedValues = (r: Resolved<ScopedSettings>): ScopedSettings => ({
  idleCloseMin: r.idleCloseMin.value,
  windowSize: r.windowSize.value,
  runsPerProfile: r.runsPerProfile.value,
  takeoverTimeoutMin: r.takeoverTimeoutMin.value,
  defaultPriority: r.defaultPriority.value,
  redactSelectors: r.redactSelectors.value,
  agentAccess: r.agentAccess.value,
  about: r.about.value,
  proxy: r.proxy.value,
  proxySecret: r.proxySecret.value,
  proxyBypass: r.proxyBypass.value,
});
