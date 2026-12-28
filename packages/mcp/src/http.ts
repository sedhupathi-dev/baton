/**
 * Baton's MCP server over Streamable HTTP: the sessions. The protocol is the SDK's transport; here is who a session
 * belongs to, how many there may be, when one ends, and that ending one gives back the runs it holds.
 *
 * Nothing here decides who may connect: the caller of `handle` has done that already.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { ApiError, type Client } from "@baton/shared";
import { isInitializeRequest, type ServerContext, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { ClaimStore, RELEASE_TIMEOUT_MS } from "./claims.ts";
import { createBatonMcpServer } from "./server.ts";

export const MAX_SESSIONS_PER_TOKEN = 20;
export const MAX_SESSIONS = 200;
export const MAX_OPEN_PER_SESSION = 10;
/** All of a token's sessions together, so that one token can't take all the room there is. */
export const MAX_OPEN_PER_TOKEN = 30;
export const MAX_OPEN = 100;
export const SESSION_IDLE_MS = 30 * 60 * 1000;

const NO_SESSION = "no such MCP session: start a new one";

export type McpSessionsOptions = {
  /** Gives back a run a session holds. Must work after its token was revoked. */
  release: (runId: string, claimId: string) => Promise<unknown>;
  now?: () => number;
  waitTimeoutMs?: number | undefined;
  pollMs?: number | undefined;
};

export type McpHttpRequest<F> = {
  request: Request;
  /** The body of a POST, parsed. */
  body?: unknown;
  /** The token the request came with: its session answers no other. */
  tokenId: string;
  /**
   * How this request reaches the API, e.g. where it came from. Calls made while answering it get this one, not the
   * one the session started with.
   */
  via: F;
  /** For a new session: what it works with. */
  open: () => McpSessionSetup<F>;
};

export type McpSessionSetup<F> = {
  /** A client of the API with the caller's own token; `via` tells the request being answered. */
  client: (via: () => F) => Client;
  /** The controller name; the MCP client's own name is not used. */
  name: string;
  only?: ReadonlySet<string> | undefined;
  noTakeover?: boolean | undefined;
  /** Calls `end` once the token is no good any more; returns how to stop watching. */
  watch: (end: () => void) => () => void;
};

/** A request being answered. It counts until its response is closed and its work is done. */
type Call = { holds: number; dropped: AbortController };

type Session = {
  id: string;
  tokenId: string;
  lastUsed: number;
  calls: Map<string | number, Call>;
  claims: ClaimStore;
  client: Client;
  transport: WebStandardStreamableHTTPServerTransport;
  server: ReturnType<typeof createBatonMcpServer>;
  unwatch: () => void;
  /** Set once the session ends; resolves when its runs are given back. */
  ended?: Promise<void>;
};

const requestId = (body: unknown): string | number | undefined => {
  const { id, method } = (body ?? {}) as { id?: unknown; method?: unknown };
  return typeof method === "string" && (typeof id === "string" || typeof id === "number") ? id : undefined;
};

/** The same response, telling when it is over: sent in full, or `gone` because nobody is reading any more. */
function observed(response: Response, over: () => void, gone: () => void): Response {
  if (!response.body) {
    over();
    return response;
  }
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read().catch(() => ({ done: true as const, value: undefined }));
      if (!done) return controller.enqueue(value);
      over();
      controller.close();
    },
    async cancel() {
      gone();
      await reader.cancel().catch(() => {});
    },
  });
  return new Response(body, response);
}

export function mcpSessions({ release, now = Date.now, waitTimeoutMs, pollMs }: McpSessionsOptions) {
  const sessions = new Map<string, Session>();
  const current = new AsyncLocalStorage<unknown>();
  let open = 0;
  /** The open requests of each token that has any. */
  const openOf = new Map<string, number>();
  let closed = false;

  function count(tokenId: string, change: 1 | -1): void {
    open += change;
    const own = (openOf.get(tokenId) ?? 0) + change;
    if (own > 0) openOf.set(tokenId, own);
    else openOf.delete(tokenId);
  }

  function end(session: Session): Promise<void> {
    if (session.ended) return session.ended;
    sessions.delete(session.id);
    session.unwatch();
    // Takes what is held at once; a claim made from now on is released as it arrives.
    const released = session.claims.releaseAll(async () => session.client, RELEASE_TIMEOUT_MS).catch(() => {});
    session.ended = released;
    // A client isn't told anything by a stream that just closes, and would wait for its own time-out.
    for (const id of session.calls.keys()) {
      const error = { code: -32000, message: "the MCP session ended" };
      // Refused for a request that has its answer already.
      void session.transport.send({ jsonrpc: "2.0", id, error }).catch(() => {});
    }
    // Closing aborts every waiting tool.
    void session.server.close().catch(() => {});
    return released;
  }

  const idle = (s: Session) => s.calls.size === 0;

  async function sweep(): Promise<void> {
    const limit = now() - SESSION_IDLE_MS;
    await Promise.all([...sessions.values()].filter((s) => idle(s) && s.lastUsed <= limit).map(end));
  }

  /**
   * Makes room for one more session of this token, or refuses. Never by ending one that holds a run: its agent may
   * only be thinking between two calls, and would lose the run.
   */
  function makeRoom(tokenId: string): void {
    const own = [...sessions.values()].filter((s) => s.tokenId === tokenId);
    const ownFull = own.length >= MAX_SESSIONS_PER_TOKEN;
    if (!ownFull && sessions.size < MAX_SESSIONS) return;
    const oldestSpare = (among: Session[]) =>
      among.filter((s) => idle(s) && s.claims.size === 0).sort((a, b) => a.lastUsed - b.lastUsed)[0];
    // In a full house the one asking gives up one of its own before anybody else's.
    const spare = oldestSpare(own) ?? (ownFull ? undefined : oldestSpare([...sessions.values()]));
    if (!spare) throw new ApiError("too_many", "too many MCP sessions in use: end one, or try again later");
    void end(spare);
  }

  function drop(session: Session, id: string | number, call: Call): void {
    if (--call.holds > 0) return;
    if (session.calls.get(id) === call) session.calls.delete(id);
    session.lastUsed = now();
    count(session.tokenId, -1);
  }

  async function create<F>(tokenId: string, setup: McpSessionSetup<F>, via: F, calls: Session["calls"]): Promise<Session> {
    makeRoom(tokenId);
    const id = randomBytes(32).toString("base64url");
    const inner = setup.client(() => (current.getStore() as F | undefined) ?? via);
    const claims = new ClaimStore();
    // Once the session is over its token may be too, and giving back what it holds has to work all the same.
    const client: Client = {
      fetchFile: inner.fetchFile,
      call: ((name: Parameters<Client["call"]>[0], input?: { params: { id: string }; body: { claim: string } }) =>
        session.ended && name === "runs.release" && input
          ? release(input.params.id, input.body.claim)
          : (inner.call as (n: unknown, i: unknown) => unknown)(name, input)) as Client["call"],
    };
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
      onsessionclosed: () => end(session),
    });
    const server = createBatonMcpServer({
      getClient: async () => client,
      claims,
      as: setup.name,
      only: setup.only,
      noTakeover: setup.noTakeover,
      waitTimeoutMs,
      pollMs,
      around: async <T>(ctx: ServerContext, work: (signal: AbortSignal) => Promise<T>) => {
        const key = ctx.mcpReq.id;
        const call = session.calls.get(key);
        if (!call) return work(ctx.mcpReq.signal);
        call.holds++;
        try {
          return await work(AbortSignal.any([ctx.mcpReq.signal, call.dropped.signal]));
        } finally {
          // A cancelled request gets no answer, so its stream has to be closed here.
          if (ctx.mcpReq.signal.aborted) transport.closeSSEStream(key);
          drop(session, key, call);
        }
      },
    });
    const session: Session = { id, tokenId, lastUsed: now(), calls, claims, client, transport, server, unwatch: () => {} };
    // Counted from here on, so that many at once can't pass the limits.
    sessions.set(id, session);
    try {
      await server.connect(transport);
      const unwatch = setup.watch(() => void end(session));
      if (session.ended) unwatch();
      else session.unwatch = unwatch;
    } catch (e) {
      // Left in place it would count as busy for good: its first request is never answered.
      void end(session);
      throw e;
    }
    return session;
  }

  async function handle<F>({ request, body, tokenId, via, open: setup }: McpHttpRequest<F>): Promise<Response> {
    if (closed) throw new ApiError("conflict", "baton is stopping");
    void sweep();
    const given = request.headers.get("mcp-session-id");
    const rpcId = request.method === "POST" ? requestId(body) : undefined;
    let session = given === null ? undefined : sessions.get(given);
    // Another token's session is answered like one that doesn't exist.
    if (given !== null && (!session || session.tokenId !== tokenId)) throw new ApiError("not_found", NO_SESSION);
    if (given === null && !(request.method === "POST" && isInitializeRequest(body))) {
      return Response.json(
        { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Bad Request: initialize first (no Mcp-Session-Id)" } },
        { status: 400 },
      );
    }
    if (rpcId !== undefined) {
      if (open >= MAX_OPEN) throw new ApiError("too_many", `too many open MCP requests (at most ${MAX_OPEN})`);
      if ((openOf.get(tokenId) ?? 0) >= MAX_OPEN_PER_TOKEN)
        throw new ApiError("too_many", `too many open MCP requests for this token (at most ${MAX_OPEN_PER_TOKEN})`);
      if (session && session.calls.size >= MAX_OPEN_PER_SESSION)
        throw new ApiError("too_many", `too many open requests in this MCP session (at most ${MAX_OPEN_PER_SESSION})`);
      if (session?.calls.has(rpcId)) throw new ApiError("invalid", "a request with this id is still open in this session");
    }
    // Counted before anything is awaited.
    const call: Call = { holds: 1, dropped: new AbortController() };
    if (rpcId !== undefined) {
      count(tokenId, 1);
      session?.calls.set(rpcId, call);
    }
    const created = !session;
    try {
      // With its first request already in it, so it isn't taken for an idle one while it starts.
      session ??= await create(tokenId, setup(), via, new Map(rpcId === undefined ? [] : [[rpcId, call]]));
    } catch (e) {
      if (rpcId !== undefined) count(tokenId, -1);
      throw e;
    }
    const live = session;
    live.lastUsed = now();

    let finished = false;
    const over = () => {
      if (finished || rpcId === undefined) return;
      finished = true;
      request.signal.removeEventListener("abort", gone);
      drop(live, rpcId, call);
    };
    const gone = () => {
      call.dropped.abort();
      over();
    };
    request.signal.addEventListener("abort", gone, { once: true });
    try {
      const response = await current.run(via, () => live.transport.handleRequest(request, body === undefined ? {} : { parsedBody: body }));
      // A session that could not be started is not kept.
      if (created && !response.ok) void end(live);
      if (request.signal.aborted) gone();
      return observed(response, over, gone);
    } catch (e) {
      over();
      if (created) void end(live);
      throw e;
    }
  }

  return {
    handle,
    /** Ends the sessions nobody has used for half an hour. */
    sweep,
    /** Ends every session; resolves once their runs are given back. */
    endAll: async () => void (await Promise.all([...sessions.values()].map(end))),
    /** For good: the server is stopping. */
    async close() {
      closed = true;
      await Promise.all([...sessions.values()].map(end));
    },
    get size() {
      return sessions.size;
    },
    get openRequests() {
      return open;
    },
  };
}
export type McpSessions = ReturnType<typeof mcpSessions>;
