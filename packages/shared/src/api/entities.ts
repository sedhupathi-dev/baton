import { z } from "zod";
import { Name } from "../names.ts";
import { AgentAccess, ConcreteDisplayMode, GlobalOverrides, GlobalSettings, ScopedOverrides } from "../settings.ts";

const Iso = z.iso.datetime();

export const Holder = z.strictObject({
  id: z.string(),
  /** `manual`: a person (CLI or web UI). `run`: a run process. */
  kind: z.enum(["manual", "run"]),
  since: Iso,
  lastActiveAt: Iso,
});
export type Holder = z.infer<typeof Holder>;

export const BrowserState = z.enum(["starting", "open", "closing"]);
export type BrowserState = z.infer<typeof BrowserState>;

export const Browser = z.strictObject({
  profile: Name,
  state: BrowserState,
  pid: z.int().nullable(),
  port: z.int().nullable(),
  display: z.int().nullable(),
  openedAt: Iso,
  /** Opened while the limit was already reached, after the person agreed. */
  overLimit: z.boolean(),
  holders: z.array(Holder),
  /** When the last holder let go; null while held. */
  idleSince: Iso.nullable(),
  /** The proxy this browser was opened with; left out when it goes out directly. */
  proxy: z.string().optional(),
});
export type Browser = z.infer<typeof Browser>;

export const Group = z.strictObject({
  name: Name,
  createdAt: Iso,
  profiles: z.int(),
  /** Only the settings set on this group. */
  settings: ScopedOverrides,
});
export type Group = z.infer<typeof Group>;

export const Profile = z.strictObject({
  name: Name,
  group: Name,
  createdAt: Iso,
  settings: ScopedOverrides,
  browser: Browser.nullable(),
  /** What it's for and what agent tokens may do with it, as they apply (its own, its group's or global). Missing from an older server. */
  about: z.string().nullable().optional(),
  agentAccess: AgentAccess.optional(),
});
export type Profile = z.infer<typeof Profile>;

const Source = z.enum(["profile", "group", "global", "default"]);
const resolvedOf = <T extends z.ZodType>(value: T) => z.strictObject({ value, source: Source });
export const ResolvedScoped = z.strictObject({
  proxy: resolvedOf(z.string().nullable()),
  proxySecret: resolvedOf(z.string().nullable()),
  proxyBypass: resolvedOf(z.array(z.string())),
  idleCloseMin: resolvedOf(z.int()),
  windowSize: resolvedOf(z.string()),
  runsPerProfile: resolvedOf(z.enum(["one-at-a-time", "one-per-site", "unrestricted"])),
  takeoverTimeoutMin: resolvedOf(z.int().nullable()),
  defaultPriority: resolvedOf(z.int()),
  redactSelectors: resolvedOf(z.array(z.string())),
  agentAccess: resolvedOf(AgentAccess),
  about: resolvedOf(z.string().nullable()),
});

export const ProfileDetail = z.strictObject({ ...Profile.shape, effective: ResolvedScoped });
export type ProfileDetail = z.infer<typeof ProfileDetail>;

export const MachineLoad = z.strictObject({
  cpus: z.int(),
  load1: z.number(),
  load5: z.number(),
  load15: z.number(),
  /** CPU use over the last second, 0–100. */
  cpuPercent: z.number(),
  memoryTotalMb: z.int(),
  memoryAvailableMb: z.int(),
});
export type MachineLoad = z.infer<typeof MachineLoad>;

/** Runs under way, by status, and when the next waiting one is due (for tools that keep the machine awake). */
export const RunsSummary = z.strictObject({
  queued: z.int(),
  running: z.int(),
  resting: z.int(),
  needsTakeover: z.int(),
  /**
   * When the next queued or resting run is due: its start time (`--at`, or a rest's wake time), or when it was queued
   * if it has none. A time in the past means one is due now. Null when no run is queued or resting.
   */
  nextStartAt: Iso.nullable(),
});
export type RunsSummary = z.infer<typeof RunsSummary>;

export const DisplayInfo = z.strictObject({
  auto: ConcreteDisplayMode,
  available: z.strictObject({
    xvfb: z.boolean(),
    window: z.boolean(),
    headless: z.boolean(),
  }),
});
export type DisplayInfo = z.infer<typeof DisplayInfo>;

export const Status = z.strictObject({
  version: z.string(),
  browsers: z.strictObject({ open: z.int(), max: z.int() }),
  display: DisplayInfo,
  runs: RunsSummary,
  machine: MachineLoad.nullable(),
  /** Whether `/api/mcp` is answered (the `mcpOverNetwork` setting). Missing from an older server. */
  mcpOverNetwork: z.boolean().optional(),
});
export type Status = z.infer<typeof Status>;

/** The disk space `BATON_HOME` takes, in bytes. */
export const DiskUse = z.strictObject({
  /** When this was measured. */
  at: Iso,
  /** Bytes per part of BATON_HOME. `other` is everything else in it. */
  parts: z.strictObject({
    profiles: z.int(),
    runs: z.int(),
    uploads: z.int(),
    downloads: z.int(),
    trash: z.int(),
    database: z.int(),
    backups: z.int(),
    other: z.int(),
  }),
  total: z.int(),
  /** Free space on that disk. */
  free: z.int(),
});
export type DiskUse = z.infer<typeof DiskUse>;

export const Settings = z.strictObject({ stored: GlobalOverrides, effective: GlobalSettings });
export type Settings = z.infer<typeof Settings>;

export const TokenScope = z.enum(["full", "agent"]);
export type TokenScope = z.infer<typeof TokenScope>;

/** Names of web sign-ins start with this (no other token may), so signed-in devices can be told from API tokens. */
export const WEB_DEVICE_PREFIX = "web · ";

export const Token = z.strictObject({
  id: z.string(),
  name: z.string(),
  scope: TokenScope,
  createdAt: Iso,
  lastUsedAt: Iso.nullable(),
});
export type Token = z.infer<typeof Token>;
export const TokenCreated = z.strictObject({ ...Token.shape, token: z.string() });
export type TokenCreated = z.infer<typeof TokenCreated>;

export const Event = z.strictObject({
  id: z.int(),
  at: Iso,
  type: z.string(),
  subject: z.string().nullable(),
  data: z.record(z.string(), z.unknown()),
});
export type Event = z.infer<typeof Event>;

export const TrashItem = z.strictObject({ id: z.string(), profile: Name, group: Name, deletedAt: Iso, purgeAfter: Iso });
export type TrashItem = z.infer<typeof TrashItem>;

export const OpenedBrowser = z.strictObject({ browser: Browser, holderId: z.string() });
export type OpenedBrowser = z.infer<typeof OpenedBrowser>;

/** Sent with `409 over_limit`, so the person can decide. */
export const OverLimit = z.strictObject({
  open: z.int(),
  max: z.int(),
  browsers: z.array(Name),
  machine: MachineLoad.nullable(),
});
export type OverLimit = z.infer<typeof OverLimit>;
