import { ApiError, LINK_REQUEST_HEADER, LINK_REQUEST_QUERY, WEB_DEVICE_PREFIX, WEB_REQUEST_HEADER } from "@baton/shared";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AuthService, Identity } from "../auth/service.ts";
import type { LinkSession } from "../links/service.ts";
import type { Rights } from "./policy.ts";
import { type AcceptedSource, originAllowed, type RequestSource, requestSource, type SourceConfig } from "./request-source.ts";

/** The web UI's sign-in cookie: the token itself, unreadable by page scripts, never sent by other sites. */
export const SESSION_COOKIE = "baton_session";
/** Its name over https. The prefix makes browsers insist on Secure, this host only, and Path=/. */
export const SECURE_SESSION_COOKIE = `__Host-${SESSION_COOKIE}`;
/** A takeover link's session, apart from the sign-in cookie: a browser keeps both, and neither stands in for the other. */
export const LINK_COOKIE = "baton_link";
export const SECURE_LINK_COOKIE = `__Host-${LINK_COOKIE}`;

/** The request is meant for the link's session. Only ever for less than a sign-in would give. */
const forLink = (c: Context) => c.req.header(LINK_REQUEST_HEADER) === "1" || c.req.query(LINK_REQUEST_QUERY) === "1";
export const linkSecretOf = (c: Context) => getCookie(c, sourceOf(c).https ? SECURE_LINK_COOKIE : LINK_COOKIE);

export const bearerOf = (c: Context) => c.req.header("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];

/** How a request came in: the local socket (trusted: only the owner can open it) or the network port. */
export type Transport = "local" | "network";
/** The local server marks its requests in Hono's env; nothing that comes over the network can set it. */
export const LOCAL_ENV = { transport: "local" } as const;
export const transportOf = (c: Context): Transport =>
  (c.env as { transport?: unknown } | undefined)?.transport === "local" ? "local" : "network";

const sources = new WeakMap<Request, AcceptedSource>();

/**
 * For a request baton makes to itself on someone's behalf (MCP's tools): judged as that person's own request was. Only
 * code in this process can set it (a symbol in Hono's env); no header is read for it.
 */
const CARRIED = Symbol("baton.carried");
type InnerEnv = { transport: Transport; [CARRIED]: AcceptedSource };
export const innerEnv = (c: Context): InnerEnv => ({ transport: transportOf(c), [CARRIED]: sourceOf(c) });
const carriedOf = (c: Context) => (c.env as Partial<InnerEnv> | undefined)?.[CARRIED];
export const isInner = (c: Context) => carriedOf(c) !== undefined;

/** Decides once who a request is from, and keeps it for everything that handles the request. */
export function identifySource(c: Context, address: string | undefined, config: SourceConfig): RequestSource {
  const carried = carriedOf(c);
  if (carried) {
    sources.set(c.req.raw, carried);
    return carried;
  }
  const socket = transportOf(c) === "local" ? "unix" : address;
  const source = requestSource(socket, (name) => c.req.header(name), config);
  if (source.kind !== "refused") sources.set(c.req.raw, source);
  return source;
}

/** Whether a request came over https through a trusted proxy; false for one that was refused. */
export const cameOverHttps = (c: Context) => sources.get(c.req.raw)?.https === true;

export function sourceOf(c: Context): AcceptedSource {
  const known = sources.get(c.req.raw);
  if (known) return known;
  // Nothing decided (the local socket, or a route mounted on its own): trust nothing but the socket's mark.
  const local = transportOf(c) === "local";
  return { kind: local ? "socket" : "outside", address: "unknown", https: false, proxied: false, host: undefined, origin: undefined };
}

const sessionCookieOf = (c: Context) => getCookie(c, sourceOf(c).https ? SECURE_SESSION_COOKIE : SESSION_COOKIE);

/**
 * Who is calling. `local`: the CLI, a hook or MCP on the baton machine, through the socket (with an optional token
 * whose scope applies). `web`: a browser signed in with a cookie. `remote`: a bearer token over the network,
 * answered only while the remote API is on.
 */
export type Caller =
  | { kind: "local"; token?: Identity; secret?: string }
  | { kind: "web"; token: Identity; secret: string }
  | { kind: "remote"; token: Identity; secret: string }
  /** A takeover link's session: not a sign-in, and no token. */
  | { kind: "link"; link: LinkSession; secret: string; token?: undefined };

/**
 * The lesser of the token's scope and its user's role, so an agent token stays an agent token whoever made it. A
 * token without a user, and the local socket without a token, are the baton machine's owner: admin.
 */
export function rightsOf(caller: Caller | null): Rights {
  if (!caller) return "none";
  if (caller.kind === "link") return caller.link.user ? "linkUser" : "link";
  const { token } = caller;
  if (!token) return "admin";
  if (token.scope === "agent") return "agent";
  return token.user?.role ?? "admin";
}

/**
 * How a user shows up as a run's controller and in events: their name when signed in with a browser, else their name
 * and the token's. Undefined for a token without a user.
 */
export function userLabel(token: Identity | undefined): string | undefined {
  if (!token?.user) return undefined;
  return token.kind === "session" ? token.user.name : `${token.user.name} (${token.name})`;
}

export const REMOTE_API_OFF =
  "the remote API is off: use the CLI on the baton machine (or over ssh), or turn on remoteApi in Settings to use tokens from other machines";

export const REMOTE_API_FROM_INTERNET_OFF =
  "tokens aren't answered from outside the local network: turn on remoteApiFromInternet (and remoteApi) in Settings";

/** Refuses a bearer token, saying why when there is more to say than that it's invalid. */
async function refuse(auth: AuthService, bearer: string | undefined): Promise<never> {
  const why = bearer ? await auth.whyRefused(bearer) : null;
  if (why) throw new ApiError("forbidden", why);
  throw new ApiError("unauthorized", "invalid or revoked token");
}

export async function callerOf(
  c: Context,
  auth: AuthService,
  remoteApi: (outside: boolean) => Promise<boolean>,
  links?: { session: (secret: string) => Promise<LinkSession | null> },
): Promise<Caller | null> {
  // A request for the link's session gets that or nothing: never the sign-in that may be there too.
  if (links && forLink(c)) {
    const secret = linkSecretOf(c);
    const link = secret === undefined ? null : await links.session(secret);
    return link && secret !== undefined ? { kind: "link", link, secret } : null;
  }
  const authHeader = c.req.header("authorization");
  const source = sourceOf(c);
  const outside = source.kind === "outside";
  const cookie = sessionCookieOf(c);
  const check = (secret: string) => auth.check(secret, { outside });

  if (transportOf(c) === "local") {
    if (authHeader !== undefined) {
      const bearer = bearerOf(c);
      const token = bearer ? await check(bearer) : null;
      if (!token || !bearer) return refuse(auth, bearer);
      return { kind: "local", token, secret: bearer };
    }
    if (cookie !== undefined) {
      const token = await check(cookie);
      if (!token) return refuse(auth, cookie);
      return { kind: "local", token, secret: cookie };
    }
    return { kind: "local" };
  }

  if (authHeader !== undefined) {
    const bearer = bearerOf(c);
    const token = bearer ? await check(bearer) : null;
    if (!token || !bearer) return refuse(auth, bearer);
    if (!(await remoteApi(outside))) throw new ApiError("forbidden", outside ? REMOTE_API_FROM_INTERNET_OFF : REMOTE_API_OFF);
    return { kind: "remote", token, secret: bearer };
  }
  if (!cookie) return null;
  const token = await check(cookie);
  return token ? { kind: "web", token, secret: cookie } : null;
}

/**
 * For a route that needs someone and got nobody. A browser whose user is kept out (the licence ended) is told why
 * instead of just "signed out"; public routes don't ask, so an admin can still sign in on that browser.
 */
export async function notSignedIn(c: Context, auth: AuthService): Promise<never> {
  const cookie = sessionCookieOf(c);
  const why = cookie === undefined ? null : await auth.whyRefused(cookie);
  if (why) throw new ApiError("forbidden", why, { shutOut: true });
  throw new ApiError("unauthorized", "sign in first (the web UI), or use the CLI on the baton machine");
}

/** A cookie-signed request that changes something must carry the web UI's header (other sites can't add it). */
export function requireWebHeader(c: Context, caller: Caller | null): void {
  if ((caller?.kind !== "web" && caller?.kind !== "link") || c.req.method === "GET" || c.req.method === "HEAD") return;
  if (c.req.header(WEB_REQUEST_HEADER) !== "1")
    throw new ApiError("forbidden", `requests from the web UI need the ${WEB_REQUEST_HEADER} header`);
}

/** A WebSocket opened from a page must come from baton's own page. */
export function requireSameOrigin(c: Context): void {
  const origin = c.req.header("origin");
  if (!origin) return; // not a browser (CLI, agent)
  if (!originAllowed(sourceOf(c), origin)) throw new ApiError("forbidden", "the live view only accepts connections from baton's own page");
}

/** Browsers keep a cookie at most 400 days; the session behind it ends much sooner (see auth/sessions.ts). */
const COOKIE_MAX_AGE_S = 400 * 24 * 60 * 60;

export function setSessionCookie(c: Context, token: string): void {
  const secure = sourceOf(c).https;
  setCookie(c, secure ? SECURE_SESSION_COOKIE : SESSION_COOKIE, token, {
    path: "/",
    httpOnly: true,
    sameSite: "Strict",
    maxAge: COOKIE_MAX_AGE_S,
    secure,
  });
}

/** Both names, whichever the browser holds. */
export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  deleteCookie(c, SECURE_SESSION_COOKIE, { path: "/", secure: true });
}

export function setLinkCookie(c: Context, secret: string, maxAge: number): void {
  const secure = sourceOf(c).https;
  setCookie(c, secure ? SECURE_LINK_COOKIE : LINK_COOKIE, secret, { path: "/", httpOnly: true, sameSite: "Strict", maxAge, secure });
}

export function clearLinkCookie(c: Context): void {
  deleteCookie(c, LINK_COOKIE, { path: "/" });
  deleteCookie(c, SECURE_LINK_COOKIE, { path: "/", secure: true });
}

/** A readable token name for a signed-in browser, from its user agent. */
export function deviceName(userAgent: string | undefined): string {
  const ua = userAgent ?? "";
  const browser = /Firefox\//.test(ua)
    ? "Firefox"
    : /Edg\//.test(ua)
      ? "Edge"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "browser";
  const os = /Android/.test(ua)
    ? "Android"
    : /iPhone|iPad/.test(ua)
      ? "iOS"
      : /Windows/.test(ua)
        ? "Windows"
        : /Mac OS/.test(ua)
          ? "macOS"
          : /Linux/.test(ua)
            ? "Linux"
            : "";
  return `${WEB_DEVICE_PREFIX}${browser}${os ? ` on ${os}` : ""}`;
}
