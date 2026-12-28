import { z } from "zod";
import { Name } from "../names.ts";
import { GlobalOverrides, ScopedOverrides, settingsPatch } from "../settings.ts";
import { AuditCheck, AuditFilter, AuditPage } from "./audit.ts";
import { ChannelAdd, ChannelChange, ChannelSummary, ChannelTestResult } from "./channels.ts";
import {
  Browser,
  DiskUse,
  Event,
  Group,
  OpenedBrowser,
  Profile,
  ProfileDetail,
  Settings,
  Status,
  Token,
  TokenCreated,
  TokenScope,
  TrashItem,
} from "./entities.ts";
import { Hook, HookSpec } from "./hooks.ts";
import { LicenceStatus } from "./licence.ts";
import { LinkCreated, LinkInfo, LinkSecret, LinkSessionInfo, LinkSummary } from "./links.ts";
import { PageCommand, PageResult } from "./page.ts";
import { Automation, AutomationsStats, LogLine, Pace, RunDetail, RunStatus, RunsPage, TakeWhen } from "./runs.ts";
import { RunSecret, SecretName, SecretSetResult, SecretSummary } from "./secrets.ts";
import { MAX_PASSWORD_LENGTH, Me, User, UserName, UserRole } from "./users.ts";

/** A claim id from `runs.claim`: proof that a command comes from whoever holds the run. */
const ClaimId = z.string().min(1).max(100);

export type Method = "GET" | "POST" | "PATCH" | "DELETE";

/** One API route: its HTTP shape and the schemas of everything that goes in and out. */
export type RouteDef = {
  method: Method;
  path: `/api/${string}`;
  /** false = callable without a token (health, sign-in). */
  auth?: false;
  params?: z.ZodObject;
  query?: z.ZodObject;
  body?: z.ZodType;
  response: z.ZodType;
};

const route = <const D extends RouteDef>(def: D) => def;

/** Query strings carry text; these accept the typed value from the client and the text form on the server. */
const intParam = z.union([
  z.int(),
  z
    .string()
    .regex(/^-?\d+$/)
    .transform(Number),
]);
const boolParam = z.union([z.boolean(), z.enum(["true", "false"]).transform((v) => v === "true")]);

const byName = z.strictObject({ name: Name });
const byId = z.strictObject({ id: z.string().min(1) });
const Ok = z.strictObject({ ok: z.literal(true) });

export const routes = {
  health: route({
    method: "GET",
    path: "/api/health",
    auth: false,
    response: z.strictObject({ ok: z.literal(true), version: z.string() }),
  }),
  status: route({ method: "GET", path: "/api/status", response: Status }),
  /** Apart from `status`: adding up the profiles takes long, and the web UI asks for `status` often. */
  disk: route({ method: "GET", path: "/api/disk", response: DiskUse }),

  /** Web sign-in: the admin password sets this device's sign-in cookie. */
  "session.create": route({
    method: "POST",
    path: "/api/session",
    auth: false,
    /** Without `user`: `admin`, while that's the only user. */
    body: z.strictObject({ user: z.string().max(100).optional(), password: z.string().max(MAX_PASSWORD_LENGTH) }),
    response: Ok,
  }),
  /** Whether this device is signed in (the web UI asks at start). */
  "session.get": route({
    method: "GET",
    path: "/api/session",
    auth: false,
    response: z.strictObject({
      signedIn: z.boolean(),
      name: z.string().optional(),
      role: UserRole.optional(),
      /** Set instead of a role for the session of a takeover link. */
      link: LinkSessionInfo.optional(),
    }),
  }),
  /** Signs this device out and revokes its token. */
  "session.delete": route({ method: "DELETE", path: "/api/session", response: Ok }),

  /** Sign in: the admin password (or an existing token) gets a new token. */
  "tokens.create": route({
    method: "POST",
    path: "/api/tokens",
    auth: false,
    body: z.strictObject({
      name: z.string().min(1).max(100),
      user: z.string().max(100).optional(),
      password: z.string().max(MAX_PASSWORD_LENGTH).optional(),
      scope: TokenScope.optional(),
    }),
    response: TokenCreated,
  }),
  "tokens.list": route({ method: "GET", path: "/api/tokens", response: z.array(Token) }),
  "tokens.revoke": route({ method: "DELETE", path: "/api/tokens/:id", params: byId, response: Ok }),

  "settings.get": route({ method: "GET", path: "/api/settings", response: Settings }),
  "settings.patch": route({ method: "PATCH", path: "/api/settings", body: settingsPatch(GlobalOverrides), response: Settings }),

  "groups.list": route({ method: "GET", path: "/api/groups", response: z.array(Group) }),
  "groups.create": route({
    method: "POST",
    path: "/api/groups",
    body: z.strictObject({ name: Name, settings: ScopedOverrides.optional() }),
    response: Group,
  }),
  "groups.get": route({ method: "GET", path: "/api/groups/:name", params: byName, response: Group }),
  "groups.patch": route({
    method: "PATCH",
    path: "/api/groups/:name",
    params: byName,
    body: settingsPatch(ScopedOverrides),
    response: Group,
  }),
  "groups.delete": route({ method: "DELETE", path: "/api/groups/:name", params: byName, response: Ok }),

  "profiles.list": route({
    method: "GET",
    path: "/api/profiles",
    query: z.strictObject({ group: Name.optional() }),
    response: z.array(Profile),
  }),
  "profiles.create": route({
    method: "POST",
    path: "/api/profiles",
    body: z.strictObject({ name: Name, group: Name, settings: ScopedOverrides.optional() }),
    response: ProfileDetail,
  }),
  "profiles.get": route({ method: "GET", path: "/api/profiles/:name", params: byName, response: ProfileDetail }),
  "profiles.patch": route({
    method: "PATCH",
    path: "/api/profiles/:name",
    params: byName,
    body: z.strictObject({ ...settingsPatch(ScopedOverrides).shape, group: Name.optional() }),
    response: ProfileDetail,
  }),
  /** Moves the profile's browser data to the trash. */
  "profiles.delete": route({ method: "DELETE", path: "/api/profiles/:name", params: byName, response: TrashItem }),

  /** Opens the profile's browser (or joins it) and returns a hold. `409 over_limit` when the limit is reached. */
  "browser.open": route({
    method: "POST",
    path: "/api/profiles/:name/browser",
    params: byName,
    body: z.strictObject({ overLimit: z.boolean().optional() }),
    response: OpenedBrowser,
  }),
  /** Keeps a manual hold alive (the web UI's live view calls it while someone watches). */
  "browser.touch": route({
    method: "POST",
    path: "/api/profiles/:name/browser/touch",
    params: byName,
    body: z.strictObject({ holderId: z.string() }),
    response: Browser,
  }),
  /** Releases manual holds and closes the browser. Refused while a run holds it, unless `force`. */
  "browser.close": route({
    method: "DELETE",
    path: "/api/profiles/:name/browser",
    params: byName,
    query: z.strictObject({ force: boolParam.optional() }),
    response: Ok,
  }),
  "browsers.list": route({ method: "GET", path: "/api/browsers", response: z.array(Browser) }),

  "events.list": route({
    method: "GET",
    path: "/api/events",
    query: z.strictObject({ after: intParam.optional(), limit: intParam.optional() }),
    response: z.array(Event),
  }),

  "automations.list": route({ method: "GET", path: "/api/automations", response: z.array(Automation) }),
  /** Registers an automation file by its absolute path on the server's machine. */
  "automations.add": route({
    method: "POST",
    path: "/api/automations",
    body: z.strictObject({ path: z.string().min(1) }),
    response: Automation,
  }),
  "automations.get": route({ method: "GET", path: "/api/automations/:name", params: byName, response: Automation }),
  /** Reads the file again (its name must stay the same). */
  "automations.reload": route({ method: "POST", path: "/api/automations/:name/reload", params: byName, response: Automation }),
  "automations.delete": route({ method: "DELETE", path: "/api/automations/:name", params: byName, response: Ok }),

  /** Queues a run; it starts when its profile is free and a browser slot is (oldest first). */
  "runs.start": route({
    method: "POST",
    path: "/api/runs",
    body: z.strictObject({
      automation: Name,
      profile: Name,
      input: z.unknown().optional(),
      /**
       * Instead of `input`: the input of this earlier run of the same automation, sensitive values included (they're
       * never sent out). Not for agent tokens.
       */
      inputFrom: z.string().optional(),
      /** Higher runs first; default: the profile's (or group's, or global) `defaultPriority`. */
      priority: z.int().min(-100).max(100).optional(),
      /** Don't start before this time. */
      notBefore: z.iso.datetime().optional(),
      /** How fast `ctx.type` and `ctx.pause` go; default: the automation's `pace`. */
      pace: Pace.optional(),
      /** Hooks for this run only, on top of the automation's and the global ones (unless `noDefaultHooks`). */
      hooks: z.array(HookSpec).max(20).optional(),
      noDefaultHooks: z.boolean().optional(),
      /** When it would finish, wait for a takeover instead, on the last page with the browser kept. */
      handoverAtEnd: z.boolean().optional(),
      /** Optional idempotency key: repeating it with the same automation, profile and input returns the existing run (remembered as long as the run exists). */
      requestKey: z.string().trim().min(1).max(200).optional(),
    }),
    response: RunDetail,
  }),
  /**
   * A manual run: a run of baton's own `manual` automation, which opens a tab in the profile's browser (at `url`, if
   * given) and waits for a takeover there, so a person or an agent can use the page commands without an automation
   * of their own. Resuming it ends it. Only the hooks of the run itself fire for it (none: not the global ones).
   */
  "runs.manual": route({
    method: "POST",
    path: "/api/manual-runs",
    body: z.strictObject({ profile: Name, url: z.url().optional() }),
    response: RunDetail,
  }),
  /**
   * Runs, newest first. `active` true keeps the runs under way (queued, running, resting, needs takeover), false the
   * rest; `since` keeps runs queued at or after that time. One page of `limit` runs (default 100); `next` is the
   * `before` for the page after it (null on the last page), `total` how many runs match the filters.
   */
  "runs.list": route({
    method: "GET",
    path: "/api/runs",
    query: z.strictObject({
      status: RunStatus.optional(),
      automation: Name.optional(),
      profile: Name.optional(),
      active: boolParam.optional(),
      since: z.iso.datetime({ offset: true }).optional(),
      before: z.string().min(1).optional(),
      limit: intParam.pipe(z.int().min(1).max(500)).optional(),
    }),
    response: RunsPage,
  }),
  "runs.get": route({ method: "GET", path: "/api/runs/:id", params: byId, response: RunDetail }),
  /** Changes a queued or resting run's priority or start time (null: start as soon as possible). */
  "runs.patch": route({
    method: "PATCH",
    path: "/api/runs/:id",
    params: byId,
    body: z.strictObject({ priority: z.int().min(-100).max(100).optional(), notBefore: z.iso.datetime().nullable().optional() }),
    response: RunDetail,
  }),
  /** Stops a queued, running or waiting run. A running step gets a moment to end, then its process is killed. */
  "runs.stop": route({ method: "POST", path: "/api/runs/:id/stop", params: byId, response: RunDetail }),
  /**
   * Takes control of a waiting run (one person or agent at a time), or asks the running script for it: `when`
   * now (the step is cut off), after this step (default), after this item, or at the end (after the last item). The claim id goes with later commands;
   * `runs.release` with it cancels a request that hasn't been granted yet.
   */
  "runs.claim": route({
    method: "POST",
    path: "/api/runs/:id/claim",
    params: byId,
    body: z.strictObject({ as: z.string().trim().min(1).max(60), when: TakeWhen.optional() }),
    response: z.strictObject({ claimId: ClaimId, run: RunDetail }),
  }),
  /** Keeps a claim alive (the web UI pings while someone holds a run). */
  "runs.touch": route({
    method: "POST",
    path: "/api/runs/:id/touch",
    params: byId,
    body: z.strictObject({ claim: ClaimId }),
    response: RunDetail,
  }),
  /** Gives control back: the run waits for someone again. */
  "runs.release": route({
    method: "POST",
    path: "/api/runs/:id/release",
    params: byId,
    body: z.strictObject({ claim: ClaimId }),
    response: RunDetail,
  }),
  /**
   * Hands a waiting or parked run back to the script. Without `from` it goes on at the step that didn't finish
   * (a `once` step's outcome is asked first); `from` and `item` choose exactly where.
   */
  "runs.resume": route({
    method: "POST",
    path: "/api/runs/:id/resume",
    params: byId,
    body: z.strictObject({ claim: ClaimId.optional(), from: z.string().min(1).optional(), item: z.int().min(0).optional() }),
    response: RunDetail,
  }),
  /**
   * For the person in control of a waiting run whose `until` check passed: keep control instead of letting baton
   * resume it. Baton stops checking until they release the run.
   */
  "runs.keep": route({
    method: "POST",
    path: "/api/runs/:id/keep",
    params: byId,
    body: z.strictObject({ claim: ClaimId }),
    response: RunDetail,
  }),
  /** Gives a waiting run up for now: its tab closes and its browser is let go; it can be resumed later. */
  "runs.park": route({
    method: "POST",
    path: "/api/runs/:id/park",
    params: byId,
    body: z.strictObject({ claim: ClaimId.optional(), reason: z.string().max(500).optional() }),
    response: RunDetail,
  }),
  /** Acts in a waiting run's tab, for whoever holds it (agents' tools: snapshot, click, fill, eval, actions…). */
  "runs.page": route({
    method: "POST",
    path: "/api/runs/:id/page",
    params: byId,
    body: z.strictObject({ claim: ClaimId, command: PageCommand }),
    response: PageResult,
  }),
  /** Names and allowed sites of secrets that can be filled in this run via `fillSecret` (sites not empty). */
  "runs.secrets": route({
    method: "GET",
    path: "/api/runs/:id/secrets",
    params: byId,
    response: z.array(RunSecret),
  }),
  /** A link that hands this waiting run to whoever opens it (team licence). Its address is only in this answer. */
  "runs.link": route({ method: "POST", path: "/api/runs/:id/links", params: byId, response: LinkCreated }),
  /** Links that can still be used, or whose session is still running. */
  "links.list": route({ method: "GET", path: "/api/links", response: z.array(LinkSummary) }),
  /** Ends a link and its session. */
  "links.revoke": route({ method: "DELETE", path: "/api/links/:id", params: byId, response: Ok }),
  /** What the link's page shows. Uses nothing up. A POST, so that the secret is in no address. */
  "link.open": route({
    method: "POST",
    path: "/api/link/open",
    auth: false,
    body: z.strictObject({ secret: LinkSecret }),
    response: LinkInfo,
  }),
  /** The link's button: uses it up and gives this browser a session for its run only. */
  "link.use": route({
    method: "POST",
    path: "/api/link/use",
    auth: false,
    body: z.strictObject({
      secret: LinkSecret,
      user: z.string().max(100).optional(),
      password: z.string().max(MAX_PASSWORD_LENGTH).optional(),
    }),
    response: LinkSessionInfo,
  }),
  /** Log lines from line `after` on (0-based); `next` is what to pass to get the lines after these. */
  "runs.log": route({
    method: "GET",
    path: "/api/runs/:id/log",
    params: byId,
    query: z.strictObject({ after: intParam.optional() }),
    response: z.strictObject({ lines: z.array(LogLine), next: z.int(), ended: z.boolean() }),
  }),

  /** Per-automation run statistics over the last 1–90 days (default 30), excluding baton's own `manual` runs. */
  "stats.automations": route({
    method: "GET",
    path: "/api/stats/automations",
    query: z.strictObject({
      days: intParam.pipe(z.int().min(1).max(90)).optional(),
      automation: Name.optional(),
    }),
    response: AutomationsStats,
  }),

  "hooks.list": route({ method: "GET", path: "/api/hooks", response: z.array(Hook) }),
  "hooks.add": route({ method: "POST", path: "/api/hooks", body: HookSpec, response: Hook }),
  "hooks.delete": route({ method: "DELETE", path: "/api/hooks/:id", params: byId, response: Ok }),

  "channels.list": route({ method: "GET", path: "/api/channels", response: z.array(ChannelSummary) }),
  /** A place to send messages to (team licence). The webhook's address and the mail password are never given back. */
  "channels.add": route({ method: "POST", path: "/api/channels", body: ChannelAdd, response: ChannelSummary }),
  /** Also pauses and resumes; pausing works without a licence. */
  "channels.change": route({
    method: "PATCH",
    path: "/api/channels/:name",
    params: z.strictObject({ name: Name }),
    body: ChannelChange,
    response: ChannelSummary,
  }),
  "channels.remove": route({ method: "DELETE", path: "/api/channels/:name", params: z.strictObject({ name: Name }), response: Ok }),
  /** Sends a test message now and says whether it arrived. */
  "channels.test": route({
    method: "POST",
    path: "/api/channels/:name/test",
    params: z.strictObject({ name: Name }),
    response: ChannelTestResult,
  }),

  "trash.list": route({ method: "GET", path: "/api/trash", response: z.array(TrashItem) }),
  "trash.restore": route({ method: "POST", path: "/api/trash/:id/restore", params: byId, response: ProfileDetail }),
  "trash.delete": route({ method: "DELETE", path: "/api/trash/:id", params: byId, response: Ok }),
  "trash.empty": route({ method: "DELETE", path: "/api/trash", response: z.strictObject({ removed: z.int() }) }),

  "secrets.list": route({
    method: "GET",
    path: "/api/secrets",
    query: z.strictObject({ group: Name.optional(), profile: Name.optional() }),
    response: z.array(SecretSummary),
  }),
  "secrets.set": route({
    method: "POST",
    path: "/api/secrets",
    body: z.strictObject({
      name: SecretName,
      group: Name.optional(),
      profile: Name.optional(),
      value: z.string().min(1).max(65_536).optional(),
      sites: z.array(z.string()).max(100).optional(),
    }),
    response: SecretSetResult,
  }),
  "secrets.delete": route({
    method: "DELETE",
    path: "/api/secrets/:name",
    params: z.strictObject({ name: SecretName }),
    query: z.strictObject({ group: Name.optional(), profile: Name.optional() }),
    response: Ok,
  }),

  "users.list": route({ method: "GET", path: "/api/users", response: z.array(User) }),
  "users.create": route({
    method: "POST",
    path: "/api/users",
    body: z.strictObject({ name: UserName, role: UserRole, password: z.string().max(MAX_PASSWORD_LENGTH) }),
    response: User,
  }),
  "users.update": route({
    method: "PATCH",
    path: "/api/users/:name",
    params: z.strictObject({ name: UserName }),
    body: z.strictObject({
      role: UserRole.optional(),
      disabled: z.boolean().optional(),
      password: z.string().max(MAX_PASSWORD_LENGTH).optional(),
    }),
    response: User,
  }),
  "users.delete": route({ method: "DELETE", path: "/api/users/:name", params: z.strictObject({ name: UserName }), response: Ok }),

  "me.get": route({ method: "GET", path: "/api/me", response: Me }),
  /** One's own password; needs the current one and signs out one's other browsers. */
  "me.password": route({
    method: "POST",
    path: "/api/me/password",
    body: z.strictObject({ old: z.string().max(MAX_PASSWORD_LENGTH), password: z.string().max(MAX_PASSWORD_LENGTH) }),
    response: Ok,
  }),
  "licence.get": route({ method: "GET", path: "/api/licence", response: LicenceStatus }),
  /** Stores a licence key; refused unless it's valid now. */
  "licence.set": route({
    method: "POST",
    path: "/api/licence",
    body: z.strictObject({ key: z.string().max(10_000) }),
    response: LicenceStatus,
  }),
  "licence.delete": route({ method: "DELETE", path: "/api/licence", response: Ok }),

  /** The audit log, newest first (team licence). The export is `AUDIT_EXPORT_PATH`. */
  "audit.list": route({
    method: "GET",
    path: "/api/audit",
    query: z.strictObject({
      ...AuditFilter.shape,
      before: intParam.optional(),
      limit: intParam.pipe(z.int().min(1).max(1000)).optional(),
    }),
    response: AuditPage,
  }),
  /** Walks the whole chain and says the first place where it doesn't fit (team licence). */
  "audit.check": route({ method: "GET", path: "/api/audit/check", response: AuditCheck }),
} as const satisfies Record<string, RouteDef>;

export type Routes = typeof routes;
export type RouteName = keyof Routes;

/** What a caller passes: `params`, `query` and `body`, each only when the route has it. */
export type RouteInput<D extends RouteDef> = (D extends { params: infer P extends z.ZodType }
  ? { params: z.input<P> }
  : { params?: never }) &
  (D extends { query: infer Q extends z.ZodType } ? { query?: z.input<Q> } : { query?: never }) &
  (D extends { body: infer B extends z.ZodType } ? { body: z.input<B> } : { body?: never });

/** What a route answers with, after validation. */
export type RouteOutput<D extends RouteDef> = z.output<D["response"]>;
