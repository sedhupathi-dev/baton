/** What the HTTP sessions keep: nothing of an ended one. The rest of them is tested through `/api/mcp` in the server. */
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { Client, RunDetail } from "@baton/shared";
import { describe, expect, it, vi } from "vitest";
import { MAX_SESSIONS, MAX_SESSIONS_PER_TOKEN, mcpSessions, SESSION_IDLE_MS } from "./http.ts";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
};

describe("MCP sessions", () => {
  it("free the memory of the ones that ended", async () => {
    let now = 0;
    const sessions = mcpSessions({ release: async () => {}, now: () => now });
    const clients: WeakRef<Client>[] = [];
    const start = async () => {
      const request = new Request("http://baton.internal/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      });
      const response = await sessions.handle({
        request,
        body: initialize,
        tokenId: "t1",
        via: null,
        open: () => ({
          client: () => {
            const client = { call: async () => [], fetchFile: async () => ({}) } as unknown as Client;
            clients.push(new WeakRef(client));
            return client;
          },
          name: "bot",
          watch: () => () => {},
        }),
      });
      await response.text();
    };
    for (let i = 0; i < 5; i++) await start();
    expect(sessions.size).toBe(5);
    gc();
    expect(clients.filter((c) => c.deref()).length).toBe(5);

    now = SESSION_IDLE_MS;
    await sessions.sweep();
    expect(sessions.size).toBe(0);
    expect(sessions.openRequests).toBe(0);
    await vi.waitFor(
      () => {
        gc();
        expect(clients.filter((c) => c.deref())).toEqual([]);
      },
      { timeout: 30_000, interval: 50 },
    );
  }, 60_000);
});

/** A run that whoever claims it holds at once, as far as a session can tell. */
const heldRun = (id: string) =>
  ({
    id,
    automation: "upload-listing",
    profile: "acct-a",
    status: "needs_takeover",
    controller: { name: "bot" },
    controlRequest: null,
    unfinishedStep: null,
    files: [],
    createdAt: "2026-12-27T00:00:00.000Z",
  }) as unknown as RunDetail;

function house(watch: () => () => void = () => () => {}) {
  let now = 0;
  const released: string[] = [];
  const sessions = mcpSessions({ release: async (run) => void released.push(run), now: () => ++now });
  const client = {
    call: async (name: string, input?: { params: { id: string } }) => {
      const run = heldRun(input?.params.id ?? "r");
      return name === "runs.claim" ? { claimId: `claim-${run.id}`, run } : name === "runs.secrets" ? [] : run;
    },
    fetchFile: async () => ({}),
  } as unknown as Client;
  const send = async (tokenId: string, body: object, session?: string) => {
    const request = new Request("http://baton.internal/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(session ? { "mcp-session-id": session } : {}),
      },
    });
    const response = await sessions.handle({
      request,
      body,
      tokenId,
      via: null,
      open: () => ({ client: () => client, name: "bot", watch }),
    });
    await response.text();
    return response;
  };
  return {
    sessions,
    released,
    start: async (tokenId: string) => (await send(tokenId, initialize)).headers.get("mcp-session-id") ?? "",
    claim: (tokenId: string, session: string, run: string) =>
      send(tokenId, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "takeover_claim", arguments: { run } } }, session),
    ping: (tokenId: string, session: string) => send(tokenId, { jsonrpc: "2.0", id: 3, method: "ping" }, session),
  };
}
const isThere = (h: ReturnType<typeof house>, tokenId: string, session: string) =>
  h.ping(tokenId, session).then(
    () => true,
    () => false,
  );

describe("making room for a session", () => {
  it("refuses when every one of the token's sessions holds a run", async () => {
    const h = house();
    for (let i = 0; i < MAX_SESSIONS_PER_TOKEN; i++) await h.claim("t1", await h.start("t1"), `r${i}`);
    await expect(h.start("t1")).rejects.toThrow(/too many MCP sessions/);
    expect(h.sessions.size).toBe(MAX_SESSIONS_PER_TOKEN);
    expect(h.sessions.openRequests).toBe(0);
    expect(h.released).toEqual([]);
  });

  it("in a full house ends one of the asking token's own first, and nobody's that holds a run", async () => {
    const h = house();
    const theirs = await h.start("other");
    const holding = await h.start("other");
    await h.claim("other", holding, "r1");
    const mine = await h.start("me");
    for (let i = h.sessions.size; i < MAX_SESSIONS; i++) await h.start(`t${i % 20}`);
    await h.start("me");
    expect(await isThere(h, "me", mine)).toBe(false);
    expect(await isThere(h, "other", theirs)).toBe(true);
    expect(h.sessions.size).toBe(MAX_SESSIONS);
    // A token with none of its own takes the oldest idle one that holds nothing: not the holder, though it is older.
    await h.start("newcomer");
    expect(await isThere(h, "other", holding)).toBe(true);
    expect(h.released).toEqual([]);
  });

  it("refuses a newcomer when every session in the house holds a run", async () => {
    const h = house();
    for (let i = 0; i < MAX_SESSIONS; i++) await h.claim(`t${i % 10}`, await h.start(`t${i % 10}`), `r${i}`);
    await expect(h.start("newcomer")).rejects.toThrow(/too many MCP sessions/);
    expect(h.released).toEqual([]);
  });
});

describe("a session that fails to start", () => {
  it("is not kept, and counts for nothing", async () => {
    const h = house(() => {
      throw new Error("the watch failed");
    });
    await expect(h.start("t1")).rejects.toThrow("the watch failed");
    expect(h.sessions.size).toBe(0);
    expect(h.sessions.openRequests).toBe(0);
  });
});
