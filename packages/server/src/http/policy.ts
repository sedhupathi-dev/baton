import {
  type AccessRouteName,
  type Automation,
  type ExtraRouteName,
  mayCall,
  type PageCommand,
  type Profile,
  PUBLIC_ROUTES,
  type Rights,
  ROUTE_ACCESS,
  type RouteName,
  type Routes,
  type Run,
  RunDetail,
  type RunsPage,
  routes,
  type SinglePageCommand,
} from "@baton/shared";
import type { z } from "zod";
import { isHttpUrl } from "../runs/agent-urls.ts";

export type { ExtraRouteName, Rights };
export type PolicyRouteName = AccessRouteName;

/** Operators, agents and link sessions see runs cleaned, and may only send the page commands that can't run code. */
export const restricted = (rights: Rights) => rights === "operator" || rights === "agent" || isLink(rights);
export const isLink = (rights: Rights) => rights === "link" || rights === "linkUser";
export type Decision = { allowed: true } | { allowed: false; reason: string };

const ALLOW: Decision = { allowed: true };
const deny = (reason: string): Decision => ({ allowed: false, reason });

function checkSinglePageCommand(cmd: SinglePageCommand, who: string): Decision {
  switch (cmd.kind) {
    case "eval":
      return deny(`Running custom page scripts (eval) is not allowed for ${who}.`);
    case "action":
      return deny(`Running automation actions is not allowed for ${who}.`);
    case "goto":
      return isHttpUrl(cmd.url) ? ALLOW : deny(`Only http or https URLs: ${who} can't navigate elsewhere.`);
    case "snapshot":
    case "screenshot":
    case "click":
    case "fill":
    case "fillSecret":
    case "select":
    case "press":
    case "upload":
      return ALLOW;
    default:
      return deny(`This page command is not allowed for ${who}.`);
  }
}

function checkPageCommand(command: PageCommand, who: string): Decision {
  if (command.kind === "batch") {
    for (const item of command.commands) {
      const d = checkSinglePageCommand(item, who);
      if (!d.allowed) return d;
    }
    return ALLOW;
  }
  return checkSinglePageCommand(command, who);
}

/** The file of a picture taken by an operator or an agent: every value of the profile is covered in it. */
function ownPicture(name: unknown, who: string): Decision {
  return typeof name === "string" && /^agent-\d+\.png$/.test(name)
    ? ALLOW
    : deny(`Only the pictures they took (agent-*.png) can be downloaded by ${who}.`);
}

type RouteInputOf<N extends PolicyRouteName> = N extends RouteName
  ? (Routes[N] extends { params: infer P extends z.ZodType } ? { params: z.output<P> } : unknown) &
      (Routes[N] extends { query: infer Q extends z.ZodType } ? { query: z.output<Q> } : unknown) &
      (Routes[N] extends { body: infer B extends z.ZodType } ? { body: z.output<B> } : unknown)
  : Record<string, unknown>;

type Check<N extends PolicyRouteName> = (input: RouteInputOf<N>) => Decision;

const NO_SIGN_IN = "a takeover link without a sign-in";

/** Stored secrets and files on the server aren't for someone who never signed in. */
function checkLinkCommand(command: PageCommand): Decision {
  const items = command.kind === "batch" ? command.commands : [command];
  if (items.some((c) => c.kind === "fillSecret" || c.kind === "upload"))
    return deny(`Filling stored secrets and uploading files are not allowed with ${NO_SIGN_IN}.`);
  return checkPageCommand(command, NO_SIGN_IN);
}

const ADMIN_ONLY = "Only an admin may do this.";
const NOT_OPERATOR = "Operators can't do this.";

/** Routes agent tokens may not call at all. */
type RefusedToAgents = {
  [N in PolicyRouteName]: "agent" extends (typeof ROUTE_ACCESS)[N][number] ? never : N;
}[PolicyRouteName];

/** What an agent token is told. A route refused to agents without words here fails TypeScript compilation. */
const AGENT_REFUSALS: Record<RefusedToAgents, string> = {
  disk: "Reading disk usage is not allowed for agent tokens.",
  "session.create": "Signing in as an admin session is not allowed for agent tokens.",
  "session.delete": "Managing web sessions is not allowed for agent tokens.",
  "runs.link": "Making takeover links is not allowed for agent tokens.",
  "links.list": "Listing takeover links is not allowed for agent tokens.",
  "links.revoke": "Revoking takeover links is not allowed for agent tokens.",
  "link.open": "Opening takeover links is not allowed for agent tokens.",
  "link.use": "Using takeover links is not allowed for agent tokens.",
  "tokens.create": "Creating tokens is not allowed for agent tokens.",
  "tokens.list": "Listing tokens is not allowed for agent tokens.",
  "tokens.revoke": "Revoking tokens is not allowed for agent tokens.",
  "settings.get": "Reading settings is not allowed for agent tokens.",
  "settings.patch": "Changing settings is not allowed for agent tokens.",
  "groups.list": "Listing groups is not allowed for agent tokens.",
  "groups.create": "Creating groups is not allowed for agent tokens.",
  "groups.get": "Reading group details is not allowed for agent tokens.",
  "groups.patch": "Changing groups is not allowed for agent tokens.",
  "groups.delete": "Deleting groups is not allowed for agent tokens.",
  "profiles.create": "Creating profiles is not allowed for agent tokens.",
  "profiles.get": "Reading profile details is not allowed for agent tokens.",
  "profiles.patch": "Changing profiles is not allowed for agent tokens.",
  "profiles.delete": "Deleting profiles is not allowed for agent tokens.",
  "browser.open": "Opening browsers directly is not allowed for agent tokens.",
  "browser.touch": "Managing browser holds is not allowed for agent tokens.",
  "browser.close": "Closing browsers directly is not allowed for agent tokens.",
  "browsers.list": "Listing open browsers is not allowed for agent tokens.",
  "events.list": "Reading the event log is not allowed for agent tokens.",
  "automations.add": "Adding automations is not allowed for agent tokens.",
  "automations.reload": "Reloading automations is not allowed for agent tokens.",
  "automations.delete": "Deleting automations is not allowed for agent tokens.",
  "runs.patch": "Changing a run's schedule or priority is not allowed for agent tokens.",
  "hooks.list": "Listing hooks is not allowed for agent tokens.",
  "hooks.add": "Adding hooks is not allowed for agent tokens.",
  "hooks.delete": "Deleting hooks is not allowed for agent tokens.",
  "channels.list": "Listing channels is not allowed for agent tokens.",
  "channels.add": "Adding channels is not allowed for agent tokens.",
  "channels.change": "Changing channels is not allowed for agent tokens.",
  "channels.remove": "Removing channels is not allowed for agent tokens.",
  "channels.test": "Testing channels is not allowed for agent tokens.",
  "trash.list": "Listing trashed profiles is not allowed for agent tokens.",
  "trash.restore": "Restoring trashed profiles is not allowed for agent tokens.",
  "trash.delete": "Deleting trashed profiles is not allowed for agent tokens.",
  "trash.empty": "Emptying the trash is not allowed for agent tokens.",
  "secrets.list": "Listing secrets is not allowed for agent tokens.",
  "secrets.set": "Setting secrets is not allowed for agent tokens.",
  "secrets.delete": "Deleting secrets is not allowed for agent tokens.",
  "users.list": "Listing users is not allowed for agent tokens.",
  "users.create": "Managing users is not allowed for agent tokens.",
  "users.update": "Managing users is not allowed for agent tokens.",
  "users.delete": "Managing users is not allowed for agent tokens.",
  "me.get": "Reading the user is not allowed for agent tokens.",
  "me.password": "Changing a password is not allowed for agent tokens.",
  "licence.get": "Reading the licence is not allowed for agent tokens.",
  "licence.set": "Setting the licence is not allowed for agent tokens.",
  "licence.delete": "Removing the licence is not allowed for agent tokens.",
  "audit.list": "Reading the audit log is not allowed for agent tokens.",
  "audit.check": "Checking the audit log is not allowed for agent tokens.",
  "audit.export": "Exporting the audit log is not allowed for agent tokens.",
  "live.connect": "Opening the live browser view is not allowed for agent tokens.",
  "live.download": "Downloading files from the live view is not allowed for agent tokens.",
};

/**
 * Checks on what was sent, for routes someone may only call with some input. Who may call a route at all is in
 * `ROUTE_ACCESS`; own things only (tokens, the live view) is narrowed where it happens: `tokenReach`, live/reach.ts.
 */
const CHECKS: { [N in PolicyRouteName]?: { operator?: Check<N>; agent?: Check<N>; link?: Check<N> } } = {
  "runs.start": {
    operator: ({ body }) =>
      body.hooks !== undefined || body.noDefaultHooks !== undefined
        ? deny("Operators can't pass hooks or noDefaultHooks when starting a run.")
        : ALLOW,
    agent: ({ body }) => {
      if (body.hooks !== undefined || body.noDefaultHooks !== undefined) {
        return deny("Passing hooks or noDefaultHooks when starting a run is not allowed for agent tokens.");
      }
      if (body.inputFrom !== undefined) return deny("Agent tokens can't reuse another run's input (inputFrom).");
      return ALLOW;
    },
  },
  "runs.manual": {
    agent: ({ body }) => {
      if (body.url !== undefined && !isHttpUrl(body.url)) {
        return deny("Agent tokens can only open http or https URLs in a manual run.");
      }
      return ALLOW;
    },
  },
  "runs.page": {
    operator: ({ body }) => checkPageCommand(body.command, "operators"),
    agent: ({ body }) => checkPageCommand(body.command, "agent tokens"),
    link: ({ body }) => checkLinkCommand(body.command),
  },
  "runs.claim": {
    link: ({ body }) => (body.when === undefined ? ALLOW : deny(`Asking a running script for control is not allowed with ${NO_SIGN_IN}.`)),
  },
  "runs.resume": {
    link: ({ body }) =>
      body.from === undefined && body.item === undefined ? ALLOW : deny(`Choosing where to resume is not allowed with ${NO_SIGN_IN}.`),
  },
  // Only the pictures they took; the route also checks that they hold the run.
  "runs.file": {
    operator: ({ name }) => ownPicture(name, "operators"),
    agent: ({ name }) => ownPicture(name, "agent tokens"),
    link: ({ name }) => ownPicture(name, NO_SIGN_IN),
  },
};

/** Pure authorization check; closed by default for any unlisted route or unknown rights value. */
export function authorize<N extends PolicyRouteName>(rights: Rights, route: N, input: RouteInputOf<N>): Decision {
  if (!Object.hasOwn(ROUTE_ACCESS, route)) return deny("This route is not allowed.");
  if (rights === "admin") return ALLOW;
  if (rights === "none") return PUBLIC_ROUTES.has(route) ? ALLOW : deny("Sign in first.");
  if (rights !== "developer" && rights !== "operator" && rights !== "agent" && !isLink(rights)) return deny("This action is not allowed.");
  if (!mayCall(rights, route)) {
    if (isLink(rights)) return deny("A takeover link doesn't allow this.");
    if (rights === "agent") return deny(AGENT_REFUSALS[route as RefusedToAgents]);
    return deny(rights === "operator" && mayCall("developer", route) ? NOT_OPERATOR : ADMIN_ONLY);
  }
  if (rights === "developer") return ALLOW;
  // Someone who signed in for a link may do what an operator may, on its run.
  const kind = rights === "linkUser" ? "operator" : (rights as "operator" | "agent" | "link");
  return CHECKS[route]?.[kind]?.(input) ?? ALLOW;
}

/**
 * Which tokens and sessions a caller may list and revoke: an admin everyone's, a developer their own, an operator
 * their own sessions. For anyone else, none.
 */
export function tokenReach(rights: Rights, userId: string | undefined): { userId?: string; kind?: "session" } {
  if (rights === "admin") return {};
  if (rights === "developer" && userId !== undefined) return { userId };
  return { userId: rights === "operator" && userId !== undefined ? userId : "", kind: "session" };
}

export function redactRun(run: Run): Run {
  return { ...run, error: null, redacted: true };
}

export function redactRunDetail(run: RunDetail): RunDetail {
  return { ...run, input: null, state: null, error: null, redacted: true };
}

/** An automation without the hooks in its file: a webhook's address or a command often holds a secret. */
export function redactAutomation(automation: Automation): Automation {
  return automation.info ? { ...automation, info: { ...automation.info, hooks: [] } } : automation;
}

/** A profile without its network settings, which only admins and developers see. */
function redactProfile({ settings, browser, ...profile }: Profile): Profile {
  const { proxy: _proxy, proxySecret: _secret, proxyBypass: _bypass, ...rest } = settings;
  if (!browser) return { ...profile, settings: rest, browser };
  const { proxy: _applied, ...open } = browser;
  return { ...profile, settings: rest, browser: open };
}

/**
 * Leaves out what an agent token or operator may not read: a run's `input`, `state` and saved `error`, an
 * automation's hooks, a profile's proxy.
 */
export function redactForAgent(route: RouteName, result: unknown): unknown {
  if (routes[route].response === RunDetail) return redactRunDetail(result as RunDetail);
  switch (route) {
    case "runs.claim": {
      const r = result as { claimId: string; run: RunDetail };
      return { ...r, run: redactRunDetail(r.run) };
    }
    case "runs.list": {
      const page = result as RunsPage;
      return { ...page, runs: page.runs.map(redactRun) };
    }
    case "profiles.list":
      return (result as Profile[]).map(redactProfile);
    case "automations.get":
      return redactAutomation(result as Automation);
    case "automations.list":
      return (result as Automation[]).map(redactAutomation);
    default:
      return result;
  }
}
