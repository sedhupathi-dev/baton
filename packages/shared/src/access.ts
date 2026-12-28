/**
 * Who may call what, by name only. The server's policy (`server/src/http/policy.ts`) decides with this and its own
 * checks on what was sent; the web UI reads it to leave out what the server would refuse anyway.
 */
import type { RouteName } from "./api/routes.ts";

/** Routes served by HTTP outside the JSON contract in `routes.ts`. */
export type ExtraRouteName = "runs.file" | "live.connect" | "live.download" | "audit.export";
export type AccessRouteName = RouteName | ExtraRouteName;
/**
 * What a caller may do, most first; `none` is someone who isn't signed in. The session of a takeover link is for one
 * run only: `linkUser` if someone signed in for it, `link` without a sign-in.
 */
export type Rights = "none" | "admin" | "developer" | "operator" | "agent" | "linkUser" | "link";

const EVERYONE = ["developer", "operator", "agent"] as const;
const PEOPLE = ["developer", "operator"] as const;
const DEVELOPERS_AND_AGENTS = ["developer", "agent"] as const;
const DEVELOPERS = ["developer"] as const;
const ADMINS = [] as const;

/** Besides an admin, who may call each route. Some only with some input, or only for their own things. */
export const ROUTE_ACCESS = {
  health: EVERYONE,
  status: EVERYONE,
  disk: DEVELOPERS,

  "session.create": PEOPLE,
  "session.get": EVERYONE,
  "session.delete": PEOPLE,

  "tokens.create": DEVELOPERS,
  "tokens.list": PEOPLE,
  "tokens.revoke": PEOPLE,

  "settings.get": ADMINS,
  "settings.patch": ADMINS,

  "groups.list": DEVELOPERS,
  "groups.create": DEVELOPERS,
  "groups.get": DEVELOPERS,
  "groups.patch": DEVELOPERS,
  "groups.delete": DEVELOPERS,

  "profiles.list": EVERYONE,
  "profiles.create": DEVELOPERS,
  "profiles.get": DEVELOPERS,
  "profiles.patch": DEVELOPERS,
  "profiles.delete": DEVELOPERS,

  "browser.open": DEVELOPERS,
  "browser.touch": DEVELOPERS,
  "browser.close": DEVELOPERS,
  "browsers.list": DEVELOPERS,

  "events.list": DEVELOPERS,

  "automations.list": EVERYONE,
  "automations.add": DEVELOPERS,
  "automations.get": EVERYONE,
  "automations.reload": DEVELOPERS,
  "automations.delete": DEVELOPERS,

  "runs.start": EVERYONE,
  "runs.manual": DEVELOPERS_AND_AGENTS,
  "runs.list": EVERYONE,
  "runs.get": EVERYONE,
  "runs.patch": DEVELOPERS,
  "runs.stop": EVERYONE,
  "runs.claim": EVERYONE,
  "runs.touch": EVERYONE,
  "runs.release": EVERYONE,
  "runs.resume": EVERYONE,
  "runs.keep": EVERYONE,
  "runs.park": EVERYONE,
  "runs.page": EVERYONE,
  "runs.secrets": EVERYONE,
  "runs.log": EVERYONE,
  "runs.link": PEOPLE,

  "links.list": ADMINS,
  "links.revoke": ADMINS,
  "link.open": PEOPLE,
  "link.use": PEOPLE,

  "stats.automations": DEVELOPERS_AND_AGENTS,

  "hooks.list": ADMINS,
  "hooks.add": ADMINS,
  "hooks.delete": ADMINS,

  "channels.list": ADMINS,
  "channels.add": ADMINS,
  "channels.change": ADMINS,
  "channels.remove": ADMINS,
  "channels.test": ADMINS,

  "trash.list": ADMINS,
  "trash.restore": ADMINS,
  "trash.delete": ADMINS,
  "trash.empty": ADMINS,

  "secrets.list": DEVELOPERS,
  "secrets.set": DEVELOPERS,
  "secrets.delete": ADMINS,

  "users.list": ADMINS,
  "users.create": ADMINS,
  "users.update": ADMINS,
  "users.delete": ADMINS,

  "me.get": PEOPLE,
  "me.password": PEOPLE,

  "licence.get": ADMINS,
  "licence.set": ADMINS,
  "licence.delete": ADMINS,

  "audit.list": ADMINS,
  "audit.check": ADMINS,
  "audit.export": ADMINS,

  "runs.file": EVERYONE,
  "live.connect": PEOPLE,
  "live.download": PEOPLE,
} as const satisfies Record<AccessRouteName, readonly Rights[]>;

/** Routes someone who isn't signed in may call. */
export const PUBLIC_ROUTES: ReadonlySet<AccessRouteName> = new Set([
  "health",
  "session.create",
  "session.get",
  "tokens.create",
  "link.open",
  "link.use",
]);

/**
 * What a takeover link's session may call without a sign-in, always for its own run only. Closed by default: a route
 * isn't here unless someone put it here.
 */
export const LINK_ROUTES: ReadonlySet<AccessRouteName> = new Set<AccessRouteName>([
  "session.get",
  "session.delete",
  "runs.get",
  "runs.claim",
  "runs.touch",
  "runs.release",
  "runs.resume",
  "runs.park",
  "runs.page",
  "runs.file",
  "live.connect",
  "live.download",
]);

/** With a sign-in: what an operator may do on that one run. */
export const LINK_USER_ROUTES: ReadonlySet<AccessRouteName> = new Set<AccessRouteName>([
  ...LINK_ROUTES,
  "runs.keep",
  "runs.stop",
  "runs.log",
  "runs.secrets",
  // Only the run's automation: its steps, to resume at one.
  "automations.get",
]);

/** Whether these rights may call a route at all. Closed by default: an unknown route or rights may not. */
export function mayCall(rights: Rights, route: AccessRouteName): boolean {
  if (!Object.hasOwn(ROUTE_ACCESS, route)) return false;
  if (rights === "admin") return true;
  if (rights === "none") return PUBLIC_ROUTES.has(route);
  if (rights === "link") return LINK_ROUTES.has(route);
  if (rights === "linkUser") return LINK_USER_ROUTES.has(route);
  return (ROUTE_ACCESS[route] as readonly Rights[]).includes(rights);
}
