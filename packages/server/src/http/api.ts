import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import {
  ApiError,
  type ApiErrorBody,
  AUDIT_EXPORT_PATH,
  AuditFilter,
  AuditFormat,
  BATON_VERSION,
  type DiskUse,
  type DisplayInfo,
  type RouteDef,
  type RouteName,
  type Routes,
  routes,
  WEB_DEVICE_PREFIX,
  WEB_REQUEST_HEADER,
} from "@baton/shared";
import type { HttpBindings } from "@hono/node-server";
import { type Context, Hono } from "hono";
import type { z } from "zod";
import { asActor } from "../audit/actor.ts";
import type { AuditLog } from "../audit/log.ts";
import { auditReading } from "../audit/reading.ts";
import type { AuthService } from "../auth/service.ts";
import type { SignInGuard } from "../auth/sign-in.ts";
import type { UsersService } from "../auth/users.ts";
import type { BrowserManager } from "../browser/manager.ts";
import type { CatalogService } from "../catalog.ts";
import type { ChannelsService } from "../channels/service.ts";
import type { HooksService } from "../hooks/service.ts";
import type { LicenceService } from "../licence/service.ts";
import type { LinksService, LinkUser } from "../links/service.ts";
import type { MachineLoadSource } from "../machine/source.ts";
import type { AutomationsService } from "../runs/automations.ts";
import type { RunsService } from "../runs/service.ts";
import type { StatsService } from "../runs/stats.ts";
import type { Masker } from "../secrets/mask.ts";
import type { SecretsService } from "../secrets/service.ts";
import { actorOf } from "./actor.ts";
import { agentAccess } from "./agent-access.ts";
import { cleanForAgent } from "./agent-clean.ts";
import { bodyLimit, readJsonBody } from "./body.ts";
import { authorize, isLink, type Rights, redactForAgent, restricted, tokenReach } from "./policy.ts";
import type { AcceptedSource, SourceConfig } from "./request-source.ts";
import { securityHeaders } from "./security-headers.ts";
import {
  type Caller,
  callerOf,
  cameOverHttps,
  clearLinkCookie,
  clearSessionCookie,
  deviceName,
  identifySource,
  isInner,
  linkSecretOf,
  notSignedIn,
  REMOTE_API_FROM_INTERNET_OFF,
  REMOTE_API_OFF,
  requireWebHeader,
  rightsOf,
  setLinkCookie,
  setSessionCookie,
  sourceOf,
  transportOf,
  userLabel,
} from "./web-auth.ts";

/** What a handler receives: the validated `params`, `query` and `body` of its route. */
type HandlerInput<D extends RouteDef> = (D extends { params: infer P extends z.ZodType } ? { params: z.output<P> } : unknown) &
  (D extends { query: infer Q extends z.ZodType } ? { query: z.output<Q> } : unknown) &
  (D extends { body: infer B extends z.ZodType } ? { body: z.output<B> } : unknown);

type RequestContext = {
  caller: Caller | null;
  rights: Rights;
  transport: "local" | "network";
  source: AcceptedSource;
  userAgent: string | undefined;
  /** Web sign-in: set or clear this device's sign-in cookie. */
  setSession: (token: string) => void;
  clearSession: () => void;
  /** The cookie of a takeover link's session. */
  setLink: (secret: string, until: string) => void;
  /** The link session's cookie, whether or not the request asks to use it. */
  linkCookie: string | undefined;
  clearLink: () => void;
};
type Handler<D extends RouteDef> = (input: HandlerInput<D>, ctx: RequestContext) => Promise<z.input<D["response"]>>;
/** One handler per route: the build fails if a route of the contract has none. */
type Handlers = { [N in RouteName]: Handler<Routes[N]> };

export type ApiDeps = {
  auth: AuthService;
  users: UsersService;
  catalog: CatalogService;
  browsers: BrowserManager;
  automations: AutomationsService;
  runs: RunsService;
  stats: Pick<StatsService, "automations">;
  hooks: HooksService;
  secrets: SecretsService;
  licence: LicenceService;
  audit: AuditLog;
  links: LinksService;
  channels: ChannelsService;
  machine: MachineLoadSource;
  displayInfo: () => DisplayInfo;
  /** The time now, in milliseconds. */
  now: () => number;
  disk: () => Promise<DiskUse>;
  maxBrowsers: () => Promise<number>;
  /** Whether token calls over the network are answered (`remoteApi`, and from outside `remoteApiFromInternet`). */
  remoteApi: (outside: boolean) => Promise<boolean>;
  /** The other end of the connection. Without it (in-process requests, tests) it is this machine. */
  remoteAddress?: (c: Context) => string | undefined;
  /** Trusted proxies and names; by default none. */
  sourceConfig?: SourceConfig;
  /** Every password check goes through this. */
  signIn: SignInGuard;
  onError?: (error: unknown) => void;
};

const ok = { ok: true } as const;

/** Their answers hold nothing a run or a secret could be in. */
const SESSION_ROUTES = new Set<RouteName>(["session.create", "session.get", "session.delete"]);

/** Whose answers hold what a run or a profile says, for people who may not be signed in: cleaned for everyone. */
const LINK_ANSWERS = new Set<RouteName>(["link.open", "link.use"]);

/** How a caller shows up as a run's controller. */
const viaOf = (caller: Caller | null) =>
  caller?.kind === "web" || caller?.kind === "link" ? "web" : caller?.kind === "remote" ? "remote" : "cli";

const NOT_THIS_RUN = "a takeover link only reaches its own run";

const agentsOf = ({ catalog, runs }: Pick<ApiDeps, "catalog" | "runs">) =>
  agentAccess({ accessTo: catalog.agentAccess, run: runs.ownerOf });

function handlers({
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
  machine,
  displayInfo,
  disk,
  maxBrowsers,
  remoteApi,
  signIn,
  audit,
  links,
  channels,
}: ApiDeps): Handlers {
  const log = auditReading({ audit, licence });
  const agents = agentsOf({ catalog, runs });
  /** Profiles agents may know about. */
  const seenByAgents = async (group?: string) => (await catalog.profiles(group)).filter((p) => p.agentAccess !== "none");
  return {
    health: async () => ({ ok: true, version: BATON_VERSION }),
    status: async () => ({
      version: BATON_VERSION,
      browsers: { open: (await browsers.list()).length, max: await maxBrowsers() },
      display: displayInfo(),
      runs: await runs.summary(),
      machine: await machine().catch(() => null),
      mcpOverNetwork: (await catalog.settings()).effective.mcpOverNetwork,
    }),
    disk: async () => disk(),

    "session.create": async ({ body }, { source, userAgent, setSession }) => {
      const device = { name: deviceName(userAgent), kind: "session" as const };
      const created = await signIn(source, { name: body.user, device: device.name }, () =>
        auth.signInAndCreate(body.user, body.password, device),
      );
      setSession(created.token);
      return ok;
    },
    "session.get": async (_input, { caller, setSession }) => {
      if (caller?.kind === "web") setSession(caller.secret); // renew, so a device in use stays signed in
      // Not a sign-in: nothing may take it for one.
      if (caller?.kind === "link") return { signedIn: false, link: links.info(caller.link) };
      if (!caller) return { signedIn: false };
      const user = caller.token?.user;
      return { signedIn: true, ...(user ? { name: user.name } : {}), role: user?.role ?? "admin" };
    },
    "session.delete": async (_input, { caller, clearSession, clearLink }) => {
      if (caller?.kind === "link") {
        await links.end(caller.secret);
        clearLink();
        return ok;
      }
      if (caller?.kind === "web") await auth.signOut(caller.token);
      clearSession();
      return ok;
    },

    "tokens.create": async ({ body }, { caller, transport, source }) => {
      // Making a token from another machine is part of the remote API. The web UI may always: its tokens also work on
      // the baton machine, through the local socket, with the remote API off.
      const outside = source.kind === "outside";
      if (transport === "network" && caller?.kind !== "web" && !(await remoteApi(outside)))
        throw new ApiError("forbidden", outside ? REMOTE_API_FROM_INTERNET_OFF : REMOTE_API_OFF);
      if (body.name.trimStart().startsWith(WEB_DEVICE_PREFIX)) {
        throw new ApiError("invalid", `token names cannot start with "${WEB_DEVICE_PREFIX}" (reserved for web UI sign-in sessions)`);
      }
      const scope = body.scope ?? "full";
      // The machine's owner, naming a user with their password, gets that user's token, not an admin's.
      if (caller && (caller.token || body.user === undefined || body.password === undefined))
        return auth.createToken(body.name, { scope, userId: caller.token?.user?.id ?? null });
      if (body.password === undefined) throw new ApiError("unauthorized", "sign in with your password, or call with a valid token");
      const { user, password } = body;
      return signIn(source, { name: user, device: body.name }, () =>
        auth.signInAndCreate(user, password, { name: body.name, scope, kind: "api" }),
      );
    },
    "tokens.list": async (_input, { caller, rights }) => auth.list(tokenReach(rights, caller?.token?.user?.id)),
    "tokens.revoke": async ({ params }, { caller, rights }) => {
      await auth.revoke(params.id, tokenReach(rights, caller?.token?.user?.id));
      return ok;
    },

    "settings.get": async () => catalog.settings(),
    "settings.patch": async ({ body }) => {
      const settings = await catalog.patchSettings(body);
      await links.recheck(); // sessions without a sign-in end with that setting
      return settings;
    },

    "groups.list": async () => catalog.groups(),
    "groups.create": async ({ body }) => catalog.createGroup(body.name, body.settings),
    "groups.get": async ({ params }) => catalog.group(params.name),
    "groups.patch": async ({ params, body }) => catalog.patchGroup(params.name, body),
    "groups.delete": async ({ params }) => {
      await catalog.deleteGroup(params.name);
      return ok;
    },

    "profiles.list": async ({ query }, { rights }) => (rights === "agent" ? seenByAgents(query.group) : catalog.profiles(query.group)),
    "profiles.create": async ({ body }) => catalog.createProfile(body.name, body.group, body.settings),
    "profiles.get": async ({ params }) => catalog.profile(params.name),
    "profiles.patch": async ({ params, body }) => catalog.patchProfile(params.name, body),
    "profiles.delete": async ({ params }) => catalog.deleteProfile(params.name),

    // Recorded as asked, before the browser is touched: what can't be recorded isn't done.
    "browser.open": async ({ params, body }) => {
      await audit.record({ action: "browser.open", target: params.name, data: body.overLimit ? { overLimit: true } : {} });
      return browsers.open(params.name, { overLimit: body.overLimit ?? false });
    },
    "browser.touch": async ({ params, body }) => browsers.touch(params.name, body.holderId),
    "browser.close": async ({ params, query }) => {
      await audit.record({ action: "browser.close", target: params.name, data: query.force ? { force: true } : {} });
      await browsers.close(params.name, { force: query.force ?? false });
      return ok;
    },
    "browsers.list": async () => browsers.list(),

    "events.list": async ({ query }) => catalog.events(query.after, query.limit),

    "automations.list": async () => automations.list(),
    "automations.add": async ({ body }) => automations.add(body.path),
    "automations.get": async ({ params }) => automations.get(params.name),
    "automations.reload": async ({ params }) => automations.reload(params.name),
    "automations.delete": async ({ params }) => {
      await automations.remove(params.name);
      return ok;
    },

    "runs.start": async ({ body }) => runs.start(body),
    "runs.manual": async ({ body }) => runs.manual(body),
    "runs.list": async ({ query }, { rights }) =>
      runs.list(rights === "agent" ? { ...query, profileIds: await catalog.idsForAgents() } : query),
    "runs.get": async ({ params }) => runs.get(params.id),
    "runs.patch": async ({ params, body }) => runs.patch(params.id, body),
    "runs.stop": async ({ params }) => runs.stop(params.id),
    "runs.log": async ({ params, query }) => runs.log(params.id, query.after),
    // Signed-in users are named; a token without a user names itself (`--as`), or is the web UI's signed-in device.
    "runs.claim": async ({ params, body }, { caller, rights }) =>
      caller?.kind === "link"
        ? runs.claim(params.id, caller.link.name, viaOf(caller), body.when, caller.link.claimUser, {
            linkId: caller.link.linkId,
            check: async () => {
              if (!(await links.session(caller.secret))) throw new ApiError("unauthorized", "the takeover link's session has ended");
              // Without a sign-in never a running script; with one only when the request says when.
              return { waitingOnly: !caller.link.user || body.when === undefined };
            },
          })
        : runs.claim(
            params.id,
            userLabel(caller?.token) ?? (caller?.kind === "web" ? caller.token.name : body.as),
            viaOf(caller),
            body.when,
            caller?.token?.user?.id,
            // Again inside the run's lock: a run that waited may have gone on, and must not be taken from its script.
            rights === "agent"
              ? { check: async () => ({ waitingOnly: (await agents.check("runs.claim", { run: params.id })) !== "full" }) }
              : undefined,
          ),
    "runs.touch": async ({ params, body }) => runs.touch(params.id, body.claim),
    "runs.release": async ({ params, body }) => runs.release(params.id, body.claim),
    "runs.resume": async ({ params, body }, { rights }) =>
      runs.resume(
        params.id,
        body,
        rights === "agent" ? async () => ({ stuckOnly: (await agents.check("runs.resume", { run: params.id })) !== "full" }) : undefined,
      ),
    "runs.keep": async ({ params, body }) => runs.keep(params.id, body.claim),
    "runs.park": async ({ params, body }) => runs.park(params.id, body),
    "runs.page": async ({ params, body }, { rights }) => runs.page(params.id, body.claim, body.command, { agent: restricted(rights) }),
    "runs.secrets": async ({ params }) => runs.secretsForRun(params.id),
    "runs.link": async ({ params }, { caller }) =>
      links.create(params.id, {
        userId: caller?.token?.user?.id ?? null,
        name: userLabel(caller?.token) ?? caller?.token?.name ?? "CLI",
      }),

    "links.list": async () => links.list(),
    "links.revoke": async ({ params }) => {
      await links.revoke(params.id);
      return ok;
    },
    "link.open": async ({ body }, { caller, source, linkCookie }) =>
      links.open(source, body.secret, caller?.token?.user?.name ?? null, linkCookie),
    "link.use": async ({ body }, { caller, source, setLink }) => {
      const signedIn = async (): Promise<LinkUser | null> => {
        const token = caller?.token;
        const { user: name, password } = body;
        // A password that was typed decides, whoever the browser is signed in as.
        if (password === undefined) return token?.user ? { userId: token.user.id, tokenId: token.id } : null;
        // The same limits and records as any sign-in, and no token: the link's session is all they get.
        const user = await signIn(source, { name, device: "takeover link" }, () => auth.signIn(name, password));
        return { userId: user.id, tokenId: null, passwordHash: user.passwordHash };
      };
      const { secret, info } = await links.use(source, body.secret, signedIn);
      setLink(secret, info.until);
      return info;
    },

    "stats.automations": async ({ query }) => stats.automations(query),

    "hooks.list": async () => hooks.list(),
    "hooks.add": async ({ body }) => hooks.add(body),
    "hooks.delete": async ({ params }) => {
      await hooks.remove(params.id);
      return ok;
    },

    "channels.list": async () => channels.list(),
    "channels.add": async ({ body }) => channels.add(body),
    "channels.change": async ({ params, body }) => channels.change(params.name, body),
    "channels.remove": async ({ params }) => {
      await channels.remove(params.name);
      return ok;
    },
    "channels.test": async ({ params }) => channels.test(params.name),

    "trash.list": async () => catalog.trash(),
    "trash.restore": async ({ params }) => catalog.restore(params.id),
    "trash.delete": async ({ params }) => {
      await catalog.removeFromTrash(params.id);
      return ok;
    },
    "trash.empty": async () => ({ removed: await catalog.emptyTrash() }),

    "secrets.list": async ({ query }) => secrets.list(query),
    "secrets.set": async ({ body }) => secrets.set(body),
    "secrets.delete": async ({ params, query }) => {
      await secrets.delete(params.name, query);
      return ok;
    },

    "users.list": async () => users.list(),
    "users.create": async ({ body }) => users.create(body),
    "users.update": async ({ params, body }) => users.update(params.name, body),
    "users.delete": async ({ params }) => {
      await users.delete(params.name);
      return ok;
    },

    "me.get": async (_input, { caller }) => {
      const user = caller?.token?.user;
      return { name: user?.name ?? null, role: user?.role ?? "admin" };
    },
    "me.password": async ({ body }, { caller, source }) => {
      const token = caller?.token;
      if (!token?.user) throw new ApiError("invalid", "sign in as a user to change your password");
      const { id } = token.user;
      await signIn(source, { name: token.user.name }, () =>
        users.changePassword(id, { old: body.old, password: body.password, keep: token.id }),
      );
      return ok;
    },

    "licence.get": async () => licence.status(),
    "licence.set": async ({ body }) => licence.set(body.key),
    "licence.delete": async () => {
      await licence.remove();
      await auth.recheck(); // only admins stay in without one
      await links.recheck();
      return ok;
    },

    "audit.list": async ({ query }) => log.list(query),
    "audit.check": async () => log.check(),
  };
}

const CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const describeIssues = (e: z.ZodError) => e.issues.map((i) => `${i.path.join(".") || "value"}: ${i.message}`).join("; ");

function parseOrInvalid<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const r = schema.safeParse(value);
  if (!r.success) throw new ApiError("invalid", `invalid ${what}: ${describeIssues(r.error)}`);
  return r.data;
}

/** The run or the profile a call names. */
function profileReached(params: Record<string, unknown>, body: unknown): { run?: string; profile?: string } {
  const { profile } = (body ?? {}) as { profile?: unknown };
  if (typeof params.id === "string") return { run: params.id };
  return typeof profile === "string" ? { profile } : {};
}

/**
 * The HTTP API: every route of the shared contract, validated on the way in and out. `extra` adds routes that
 * aren't plain request/response (the live view's WebSocket) before the API's not-found answer.
 */
export function createApi(deps: ApiDeps, extra?: (app: Hono) => void): Hono {
  const app = new Hono();
  const all = handlers(deps);
  const agents = agentsOf(deps);

  /** What an agent token or an operator is about to get, cleaned. Throws, naming the key problem, when the values can't be read. */
  async function forAgent<T>(answer: T): Promise<T> {
    let mask: Masker;
    try {
      mask = await deps.secrets.maskerForAll();
    } catch (e) {
      throw new ApiError("internal", `agent tokens get no answers while stored secrets can't be read: ${(e as Error).message}`);
    }
    return cleanForAgent(answer, mask, await deps.secrets.hasAny());
  }

  /** A link's session reaches its own run: checked on every request, not only when it was given. */
  async function ownRun(caller: Caller | null, route: RouteName, params: Record<string, unknown>, body: unknown): Promise<void> {
    if (caller?.kind !== "link") return;
    const { link } = caller;
    if (route.startsWith("runs.") && params.id !== link.runId) throw new ApiError("forbidden", NOT_THIS_RUN);
    if (route === "automations.get" && params.name !== link.automation) throw new ApiError("forbidden", NOT_THIS_RUN);
    // Without a sign-in: only while its own claim holds the run. An operator's rules let more happen without one.
    if (!link.user && ["runs.touch", "runs.release", "runs.resume", "runs.park", "runs.page"].includes(route))
      await deps.runs.checkLinkClaim(link.runId, (body as { claim?: string }).claim, link.linkId);
  }

  app.use("*", securityHeaders(cameOverHttps));
  // Who it is from, before anything else: from outside the LAN only through a trusted proxy (request-source.ts).
  app.use("*", async (c, next) => {
    // A request baton makes to itself has no connection to ask: whom it is for is carried with it.
    const address = isInner(c) ? undefined : deps.remoteAddress ? deps.remoteAddress(c) : "127.0.0.1";
    const source = identifySource(c, address, deps.sourceConfig ?? { trustedProxies: [], publicUrl: undefined, machineNames: [] });
    if (source.kind === "refused") return c.json({ error: "forbidden", message: source.reason } satisfies ApiErrorBody, 403);
    await next();
  });

  for (const name of Object.keys(routes) as RouteName[]) {
    const def: RouteDef = routes[name];
    // `all[name]` is the handler for exactly this route (checked by the Handlers type); the loop just can't
    // carry that pairing, so it's called through the common shape. Input and output are validated here.
    const handler = all[name] as (input: Record<string, unknown>, ctx: RequestContext) => Promise<unknown>;
    app.on(def.method, def.path, async (c) => {
      const caller = await callerOf(c, deps.auth, deps.remoteApi, deps.links);
      if (def.auth !== false && !caller) await notSignedIn(c, deps.auth);
      requireWebHeader(c, caller);
      // Using a link sets a cookie, signed in or not: only baton's own page may ask for that.
      // Another site's page must not use a link, nor run up an address's wrong tries.
      if ((name === "link.use" || name === "link.open") && c.req.header(WEB_REQUEST_HEADER) !== "1")
        throw new ApiError("forbidden", `this needs the ${WEB_REQUEST_HEADER} header`);
      const rights = rightsOf(caller);
      const run = async () => {
        const input: Record<string, unknown> = {};
        if (def.params) input.params = parseOrInvalid(def.params, c.req.param(), "path");
        if (def.query) input.query = parseOrInvalid(def.query, c.req.query(), "query");
        if (def.body) input.body = parseOrInvalid(def.body, await readJsonBody(c, bodyLimit(name, caller !== null)), "body");
        const decision = authorize(rights, name, input as never);
        if (!decision.allowed) throw new ApiError("forbidden", decision.reason);
        const params = (input.params ?? {}) as Record<string, unknown>;
        await ownRun(caller, name, params, input.body);
        if (rights === "agent") await agents.check(name, profileReached(params, input.body));
        return handler(input, {
          caller,
          rights,
          transport: transportOf(c),
          source: sourceOf(c),
          userAgent: c.req.header("user-agent"),
          setSession: (t) => setSessionCookie(c, t),
          clearSession: () => clearSessionCookie(c),
          setLink: (secret, until) => setLinkCookie(c, secret, Math.max(0, Math.round((Date.parse(until) - deps.now()) / 1000))),
          clearLink: () => clearLinkCookie(c),
          linkCookie: linkSecretOf(c),
        });
      };
      const act = () => asActor(actorOf(c, caller), run);
      // Operators get what agents get, cleaned the same way; their signing in and out must work even when it can't be.
      const cleaned = restricted(rights) || LINK_ANSWERS.has(name);
      if (!cleaned || ((rights === "operator" || isLink(rights)) && SESSION_ROUTES.has(name)))
        return c.json(def.response.parse(await act()));
      // Before anything happens: someone whose answer couldn't be cleaned must not claim or change something.
      await forAgent(null);
      let result: unknown;
      try {
        result = await act();
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        const { message, details } = await forAgent({ message: e.message, details: e.details });
        throw new ApiError(e.code, message, details);
      }
      return c.json(await forAgent(def.response.parse(redactForAgent(name, result))));
    });
  }

  // A run's files (screenshots, the aria snapshot, logs): bytes, so outside the JSON contract.
  app.get("/api/runs/:id/files/:name", async (c) => {
    const caller = await callerOf(c, deps.auth, deps.remoteApi, deps.links);
    if (!caller) throw new ApiError("unauthorized", "sign in first (the web UI), or use the CLI on the baton machine");
    const decision = authorize(rightsOf(caller), "runs.file", { name: c.req.param("name") });
    if (!decision.allowed) throw new ApiError("forbidden", decision.reason);
    const claim = c.req.header("x-baton-claim") ?? c.req.query("claim");
    if (caller.kind === "link") {
      if (c.req.param("id") !== caller.link.runId) throw new ApiError("forbidden", NOT_THIS_RUN);
      if (!caller.link.user) await deps.runs.checkLinkClaim(caller.link.runId, claim, caller.link.linkId);
    }
    if (rightsOf(caller) === "agent") await agents.check("runs.file", { run: c.req.param("id") });
    if (restricted(rightsOf(caller))) await deps.runs.checkHeld(c.req.param("id"), claim);
    const path = await deps.runs.filePath(c.req.param("id"), c.req.param("name"));
    if (!path) throw new ApiError("not_found", `run ${c.req.param("id")} has no file ${c.req.param("name")}`);
    const type = CONTENT_TYPES[extname(path)] ?? "application/octet-stream";
    return c.body(new Uint8Array(await readFile(path)), 200, {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
  });

  // The audit log as a file: CSV or JSON lines, so outside the JSON contract.
  const log = auditReading({ audit: deps.audit, licence: deps.licence });
  app.get(AUDIT_EXPORT_PATH, async (c) => {
    const caller = await callerOf(c, deps.auth, deps.remoteApi, deps.links);
    if (!caller) await notSignedIn(c, deps.auth);
    const decision = authorize(rightsOf(caller), "audit.export", {});
    if (!decision.allowed) throw new ApiError("forbidden", decision.reason);
    const { format = "jsonl", ...query } = c.req.query();
    const kind = parseOrInvalid(AuditFormat, format, "format");
    const filter = parseOrInvalid(AuditFilter, query, "query");
    const lines = await asActor(actorOf(c, caller), () => log.export(kind, filter));
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      // A throw here breaks the connection off, so what arrived is never taken for the whole file.
      async pull(controller) {
        const next = await lines.next().catch((e: unknown) => {
          // HTTP/1.0 (some proxies) has nothing but the close to mark the end: only a reset says it went wrong.
          const { incoming } = (c.env ?? {}) as Partial<HttpBindings>;
          if (incoming?.httpVersion === "1.0") incoming.socket.resetAndDestroy();
          throw e;
        });
        if (next.done) controller.close();
        else controller.enqueue(encoder.encode(next.value));
      },
    });
    return c.body(body, 200, {
      "content-type": kind === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8",
      "content-disposition": `attachment; filename="baton-audit.${kind}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
  });

  extra?.(app);
  app.all("/api/*", (c) => c.json({ error: "not_found", message: `no route ${c.req.method} ${c.req.path}` } satisfies ApiErrorBody, 404));
  app.onError((err, c) => {
    if (err instanceof ApiError) {
      const body: ApiErrorBody = { error: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) };
      const wait = err.code === "too_many" && (err.details as { retryAfterSec?: number } | undefined)?.retryAfterSec;
      if (wait) c.header("Retry-After", String(wait));
      return c.json(body, err.status);
    }
    deps.onError?.(err);
    return c.json({ error: "internal", message: "something went wrong in baton; see the server log" } satisfies ApiErrorBody, 500);
  });
  return app;
}
