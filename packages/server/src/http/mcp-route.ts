/**
 * `/api/mcp`: the MCP server of `baton mcp` over the network. This is the door: everything is refused here, before any
 * MCP code runs. Behind it the tools are a client of this same API with the caller's own token, so what a token may do
 * and what it gets to see is decided in one place.
 */
import { mcpSessions } from "@baton/mcp";
import { ApiError, createClient } from "@baton/shared";
import type { Context, Hono } from "hono";
import type { AuthService } from "../auth/service.ts";
import type { EventBus } from "../events/bus.ts";
import { BODY_BYTES, readJsonBody } from "./body.ts";
import { originAllowed } from "./request-source.ts";
import { bearerOf, callerOf, innerEnv, rightsOf, sourceOf, userLabel } from "./web-auth.ts";

export const MCP_PATH = "/api/mcp";
/** Never connected to: the requests are answered by the app itself. */
const INNER_URL = "http://baton.internal";
/** The longest controller name `runs.claim` takes. */
const MAX_NAME = 60;

const HOW_TO = "make one with `baton token create <name> --agent` and send it as `Authorization: Bearer <token>`";
const NEEDS_AGENT_TOKEN = `MCP takes an agent token in the Authorization header: ${HOW_TO}`;
const NOT_AN_AGENT_TOKEN = `MCP takes agent tokens only, and this token can do more: ${HOW_TO}`;
const MCP_OFF = "MCP over the network is off: an admin turns on mcpOverNetwork in Settings";

export type McpRouteDeps = {
  auth: AuthService;
  remoteApi: (outside: boolean) => Promise<boolean>;
  /** The `mcpOverNetwork` setting. */
  enabled: () => Promise<boolean>;
  /** To end every session the moment that setting is turned off. */
  events: Pick<EventBus, "subscribe">;
  /** Gives back a run an ended session held, whatever has become of its token. */
  release: (runId: string, claimId: string) => Promise<unknown>;
  now?: () => number;
  waitTimeoutMs?: number;
  pollMs?: number;
};

/** `only` and `takeover` from the address. They can only take away, so a mistake in them is refused, not passed over. */
function restrictions(url: string): { only: ReadonlySet<string> | undefined; noTakeover: boolean } {
  let only: Set<string> | undefined;
  let noTakeover = false;
  for (const [key, value] of new URL(url).searchParams) {
    if (key === "only" && !only) {
      only = new Set(
        value
          .split(",")
          .map((name) => name.trim())
          .filter((name) => name !== ""),
      );
    } else if (key === "takeover" && value === "off") noTakeover = true;
    else
      throw new ApiError(
        "invalid",
        `${MCP_PATH} takes only=<names> (once) and takeover=off in its address, and never a token: that goes in the Authorization header`,
      );
  }
  if (only?.size === 0) throw new ApiError("invalid", "only= needs at least one automation name");
  return { only, noTakeover };
}

export function mcpRoute({ auth, remoteApi, enabled, events, release, now, waitTimeoutMs, pollMs }: McpRouteDeps) {
  const sessions = mcpSessions({ release, ...(now ? { now } : {}), waitTimeoutMs, pollMs });

  /** Every so often, and when settings change: ends idle sessions, and all of them once the setting is off. */
  async function sweep(): Promise<void> {
    if (await enabled()) await sessions.sweep();
    else await sessions.endAll();
  }
  const unsubscribe = events.subscribe((event) => {
    // Should it fail, the next sweep, which reports that, sees to it.
    if (event.type === "settings.changed") void sweep().catch(() => {});
  });

  async function answer(app: Hono, c: Context): Promise<Response> {
    const source = sourceOf(c);
    const origin = c.req.header("origin");
    if (origin !== undefined && !originAllowed(source, origin)) throw new ApiError("forbidden", "MCP doesn't answer pages of other sites");
    const caller = await callerOf(c, auth, remoteApi);
    // A bearer token and nothing else: not a cookie, and not the local socket's say-so.
    const secret = bearerOf(c);
    if (!secret || !caller || caller.kind === "web" || !caller.token) throw new ApiError("unauthorized", NEEDS_AGENT_TOKEN);
    if (rightsOf(caller) !== "agent") throw new ApiError("forbidden", NOT_AN_AGENT_TOKEN);
    if (!(await enabled())) throw new ApiError("forbidden", MCP_OFF);
    const { only, noTakeover } = restrictions(c.req.url);
    const { method } = c.req;
    // No GET: baton has nothing to say on its own, so there is no stream to listen on.
    if (method !== "POST" && method !== "DELETE") return c.body(null, 405, { allow: "POST, DELETE" });
    let body: unknown;
    if (method === "POST") {
      if (!/^application\/json\s*(;|$)/i.test(c.req.header("content-type") ?? ""))
        throw new ApiError("invalid", "MCP takes application/json");
      body = await readJsonBody(c, BODY_BYTES);
      if (body === null || typeof body !== "object" || Array.isArray(body))
        throw new ApiError("invalid", "the body has to be one JSON-RPC message");
    }
    const { token } = caller;
    return sessions.handle({
      request: c.req.raw,
      body,
      tokenId: token.id,
      via: innerEnv(c),
      open: () => ({
        client: (via) =>
          createClient({
            url: INNER_URL,
            token: secret,
            // A tool may still be at work when the setting is turned off: nothing of it is answered from then on.
            fetch: async (input, init) =>
              (await enabled())
                ? app.fetch(new Request(input, init), via())
                : Response.json({ error: "forbidden", message: MCP_OFF }, { status: 403 }),
          }),
        name: (userLabel(token) ?? token.name).slice(0, MAX_NAME).trim() || "mcp",
        only,
        noTakeover,
        watch: (end) =>
          auth.watch(secret, (identity) => identity.id === token.id && identity.scope === "agent", end, {
            outside: source.kind === "outside",
          }),
      }),
    });
  }

  return {
    add: (app: Hono) => void app.all(MCP_PATH, (c) => answer(app, c)),
    sweep,
    /** For good: the server is stopping. */
    close: () => {
      unsubscribe();
      return sessions.close();
    },
    sessions,
  };
}
