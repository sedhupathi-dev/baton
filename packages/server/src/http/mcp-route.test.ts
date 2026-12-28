/**
 * `/api/mcp`: who gets in, whose a session is, how many there may be and what ending one does. In-process requests, so
 * that the address a request comes from and the clock are the test's to choose.
 */
import { writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { MAX_OPEN, MAX_OPEN_PER_SESSION, MAX_OPEN_PER_TOKEN, MAX_SESSIONS, MAX_SESSIONS_PER_TOKEN, SESSION_IDLE_MS } from "@baton/mcp";
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ApiHarness, apiHarness, sampleInfo, TEST_PASSWORD } from "../testing/api-harness.ts";
import type { SourceConfig } from "./request-source.ts";
import { LOCAL_ENV } from "./web-auth.ts";

const PROXY = "192.168.1.2";
const LAN = "192.168.1.50";
const NET = "203.0.113.7";
const CONFIG: SourceConfig = { trustedProxies: [PROXY], publicUrl: "https://baton.example.com", machineNames: ["box"] };
const lan = { "x-test-ip": LAN, host: "box:4700" };
const outside = {
  "x-test-ip": PROXY,
  "x-forwarded-for": NET,
  "x-forwarded-proto": "https",
  host: "baton.example.com",
};
const PATIENT = { timeout: 30_000 };
vi.setConfig({ testTimeout: 60_000 });

let h: ApiHarness | undefined;
const cancelled: (() => unknown)[] = [];
afterEach(async () => {
  for (const cancel of cancelled.splice(0)) await cancel();
  await h?.cleanup();
  h = undefined;
});

async function start({ on = true } = {}) {
  h = await apiHarness({ remoteAddress: (c) => c.req.header("x-test-ip"), sourceConfig: CONFIG });
  await h.client.call("settings.patch", { body: { set: { remoteApi: true, mcpOverNetwork: on } } });
  return h;
}
const harness = () => {
  if (!h) throw new Error("not started");
  return h;
};
const agentToken = async (name = "bot") => (await harness().client.call("tokens.create", { body: { name, scope: "agent" } })).token;

type Send = {
  token?: string | undefined;
  session?: string | undefined;
  from?: Record<string, string>;
  headers?: Record<string, string>;
  body?: unknown;
  method?: string;
  path?: string;
  signal?: AbortSignal;
};
async function send({ token, session, from = lan, headers = {}, body, method = "POST", path = "/api/mcp", signal }: Send) {
  return harness().app.request(path, {
    method,
    headers: {
      accept: "application/json, text/event-stream",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...from,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(session ? { "mcp-session-id": session } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    ...(signal ? { signal } : {}),
  });
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claimed name", version: "1" } },
};
/** A started session: its id. The answer is read to the end, as a client does. */
async function session(token: string, options: Partial<Send> = {}): Promise<string> {
  const res = await send({ token, body: INITIALIZE, ...options });
  expect(res.status, await res.clone().text()).toBe(200);
  await res.text();
  const id = res.headers.get("mcp-session-id");
  if (!id) throw new Error("no session id");
  return id;
}

let nextId = 10;
const toolCall = (name: string, args: Record<string, unknown> = {}, id = ++nextId) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});
type Answer = { result?: { content?: { text?: string }[]; isError?: boolean; tools?: { name: string }[] }; error?: unknown };
/** The JSON-RPC answer in a response's event stream. */
async function answerOf(res: Response): Promise<Answer> {
  const data = /^data: (.+)$/m.exec(await res.text())?.[1];
  if (!data) throw new Error("no answer in the stream");
  return JSON.parse(data) as Answer;
}
async function tool(token: string, id: string, name: string, args: Record<string, unknown> = {}, options: Partial<Send> = {}) {
  const res = await send({ token, session: id, body: toolCall(name, args), ...options });
  expect(res.status, await res.clone().text()).toBe(200);
  const answer = await answerOf(res);
  return { text: answer.result?.content?.[0]?.text ?? "", isError: answer.result?.isError === true };
}

/** A run whose script never finishes by itself. */
async function runningRun() {
  const t = harness();
  await t.client.call("groups.create", { body: { name: "team" } });
  await t.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
  const path = `${t.dir}/upload-listing.ts`;
  await writeFile(path, "");
  t.runProcesses.infos.set(path, sampleInfo("upload-listing"));
  await t.client.call("automations.add", { body: { path } });
  const run = await t.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
  await vi.waitFor(async () => expect((await t.client.call("runs.get", { params: { id: run.id } })).status).toBe("running"), PATIENT);
  await vi.waitFor(() => expect(t.runProcesses.runs.length).toBeGreaterThan(0), PATIENT);
  return run.id;
}
const runOf = (id: string) => harness().client.call("runs.get", { params: { id } });
/** A tool call that waits: its response, still open. */
async function waiting(token: string, id: string, name: string, run: string, signal?: AbortSignal) {
  const res = await send({ token, session: id, body: toolCall(name, { run }), ...(signal ? { signal } : {}) });
  // Not read here: the stream stays open while the tool waits.
  expect(res.status).toBe(200);
  cancelled.push(() => res.body?.cancel().catch(() => {}));
  return res;
}

const refused = async (res: Response, status: number, message: RegExp) => {
  const body = await res.text();
  expect(res.status, body).toBe(status);
  expect(body).toMatch(message);
  expect(res.headers.get("mcp-session-id")).toBeNull();
};
/** Nothing of MCP ran: no session, no open request. */
const untouched = () => {
  expect(harness().mcp.sessions.size).toBe(0);
  expect(harness().mcp.sessions.openRequests).toBe(0);
};

describe("who gets in", () => {
  const HOW_TO = /baton token create <name> --agent/;

  it("takes an agent token from this machine, the LAN and the local socket", async () => {
    await start();
    const token = await agentToken();
    for (const from of [lan, { "x-test-ip": "127.0.0.1" }]) expect(await session(token, { from })).toMatch(/^[\w-]{43}$/);
    const local = await harness().app.request(
      "/api/mcp",
      {
        method: "POST",
        headers: { accept: "application/json, text/event-stream", "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(INITIALIZE),
      },
      LOCAL_ENV,
    );
    expect(local.status).toBe(200);
    await local.text();
  });

  it("refuses no token, a full token, a cookie and the local socket's own say-so, saying how to make one", async () => {
    await start();
    await refused(await send({ body: INITIALIZE }), 401, HOW_TO);
    await refused(await send({ token: harness().token, body: INITIALIZE }), 403, HOW_TO);
    const signedIn = await send({
      path: "/api/session",
      headers: { "x-baton-request": "1" },
      body: { password: TEST_PASSWORD },
    });
    const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    expect(cookie).toContain("baton_session=");
    await refused(await send({ headers: { cookie, "x-baton-request": "1" }, body: INITIALIZE }), 401, HOW_TO);
    const bare = await harness().app.request("/api/mcp", { method: "POST", body: JSON.stringify(INITIALIZE) }, LOCAL_ENV);
    await refused(bare, 401, HOW_TO);
    untouched();
  });

  it("refuses a token in the address, and anything else in it that isn't only or takeover=off", async () => {
    await start();
    const token = await agentToken();
    await refused(await send({ path: `/api/mcp?token=${token}`, body: INITIALIZE }), 401, HOW_TO);
    for (const query of [`token=${token}`, "Only=a", "takeover=of", "only=", "only=a&only=b"]) {
      const res = await send({ path: `/api/mcp?${query}`, token, body: INITIALIZE });
      expect((await res.clone().text()).includes(token)).toBe(false);
      await refused(res, 400, /only/);
    }
    untouched();
  });

  it("refuses a revoked token and the token of a disabled user", async () => {
    const t = await start();
    const made = await t.client.call("tokens.create", { body: { name: "gone", scope: "agent" } });
    await t.client.call("tokens.revoke", { params: { id: made.id } });
    await refused(await send({ token: made.token, body: INITIALIZE }), 401, /invalid or revoked/);

    await t.licensed();
    await t.client.call("users.create", { body: { name: "anna", role: "developer", password: TEST_PASSWORD } });
    const anna = await t.anon.call("tokens.create", { body: { name: "bot", scope: "agent", user: "anna", password: TEST_PASSWORD } });
    await t.client.call("users.update", { params: { name: "anna" }, body: { disabled: true } });
    await refused(await send({ token: anna.token, body: INITIALIZE }), 401, /invalid or revoked/);
    untouched();
  });

  it("is off until an admin turns it on, and agents can't", async () => {
    await start({ on: false });
    const token = await agentToken();
    await refused(await send({ token, body: INITIALIZE }), 403, /mcpOverNetwork/);
    await expect(
      harness()
        .as(token)
        .call("settings.patch", { body: { set: { mcpOverNetwork: true } } }),
    ).rejects.toThrow();
    expect((await harness().client.call("status")).mcpOverNetwork).toBe(false);
    untouched();
  });

  it("follows the remote API settings, and lets the outside in only with both and through the proxy", async () => {
    const t = await start();
    const token = await agentToken();
    await refused(await send({ token, body: INITIALIZE, from: outside }), 403, /remoteApiFromInternet/);
    await refused(await send({ token, body: INITIALIZE, from: { "x-test-ip": NET, host: "baton.example.com" } }), 403, /local network/);
    // Forged by the client itself: not read.
    await refused(await send({ token, body: INITIALIZE, from: { ...outside, "x-test-ip": NET } }), 403, /local network/);
    await t.client.call("settings.patch", { body: { set: { remoteApi: false } } });
    await refused(await send({ token, body: INITIALIZE }), 403, /remoteApi/);
    untouched();
    await t.client.call("settings.patch", { body: { set: { remoteApi: true, remoteApiFromInternet: true } } });
    const id = await session(token, { from: outside });
    expect((await tool(token, id, "runs_list", {}, { from: outside })).isError).toBe(false);
  });

  it("judges the tools' requests by where this request came from", async () => {
    const t = await start();
    await t.client.call("settings.patch", { body: { set: { remoteApiFromInternet: true } } });
    const token = await agentToken();
    const run = await runningRun();
    const fromLan = await session(token);
    const fromOutside = await session(token, { from: outside });
    const atHome = await waiting(token, fromLan, "runs_wait", run);
    const away = await send({ token, session: fromOutside, from: outside, body: toolCall("runs_wait", { run }) });
    // While both wait, the outside is shut out: the requests a tool makes for an outside request are refused with it.
    await t.client.call("settings.patch", { body: { set: { remoteApiFromInternet: false } } });
    expect((await answerOf(away)).result?.content?.[0]?.text).toMatch(/remoteApiFromInternet/);
    expect(t.mcp.sessions.openRequests).toBe(1);
    await atHome.body?.cancel();
  });

  it("refuses another site's page, and names it doesn't know", async () => {
    await start();
    const token = await agentToken();
    for (const origin of ["https://evil.example.net", "http://box:4701", "null"])
      await refused(await send({ token, body: INITIALIZE, headers: { origin } }), 403, /other sites/);
    await refused(await send({ token, body: INITIALIZE, from: { ...lan, host: "evil.example.net" } }), 403, /doesn't know the name/);
    untouched();
    await session(token, { headers: { origin: "http://box:4700" } });
  });

  it("takes one JSON message of at most 1 MB", async () => {
    await start();
    const token = await agentToken();
    await refused(await send({ token, body: INITIALIZE, headers: { "content-type": "text/plain" } }), 400, /application\/json/);
    await refused(await send({ token, body: "{" }), 400, /JSON-RPC/);
    await refused(await send({ token, body: [INITIALIZE] }), 400, /one JSON-RPC message/);
    await refused(await send({ token, body: { ...INITIALIZE, padding: "x".repeat(1024 * 1024) } }), 413, /1 MB/);
    untouched();
  });

  it("offers no stream of its own, and no session without initialize", async () => {
    await start();
    const token = await agentToken();
    const id = await session(token);
    for (const method of ["GET", "PUT", "OPTIONS"]) expect((await send({ token, session: id, method })).status).toBe(405);
    const res = await send({ token, body: toolCall("runs_list") });
    expect(res.status).toBe(400);
    expect(harness().mcp.sessions.size).toBe(1);
  });
});

describe("sessions", () => {
  it("answer only the token that started them, and unknown ids alike", async () => {
    await start();
    const mine = await agentToken("mine");
    const other = await agentToken("other");
    const id = await session(mine);
    const theirs = await send({ token: other, session: id, body: toolCall("runs_list") });
    const unknown = await send({ token: other, session: "nothing", body: toolCall("runs_list") });
    expect([theirs.status, unknown.status]).toEqual([404, 404]);
    expect(await theirs.text()).toBe(await unknown.text());
    expect((await send({ token: other, session: id, method: "DELETE" })).status).toBe(404);
    expect((await tool(mine, id, "runs_list")).isError).toBe(false);
  });

  it("hold runs under the token's name, not the one the client gives", async () => {
    await start();
    const token = await agentToken("bot");
    const run = await runningRun();
    const id = await session(token);
    await waiting(token, id, "takeover_claim", run);
    await vi.waitFor(async () => expect((await runOf(run)).controlRequest?.name).toBe("bot"), PATIENT);
  });

  it("name a user's token as the user's", async () => {
    const t = await start();
    await t.licensed();
    await t.client.call("users.create", { body: { name: "anna", role: "developer", password: TEST_PASSWORD } });
    const { token } = await t.anon.call("tokens.create", { body: { name: "bot", scope: "agent", user: "anna", password: TEST_PASSWORD } });
    const run = await runningRun();
    const id = await session(token);
    // The script stops and waits for someone, so that the claim is granted at once.
    const script = t.runProcesses.runs.at(-1);
    script?.emit({ type: "tab", targetId: "tab1" });
    script?.emit({ type: "end", ending: { status: "needs_takeover", reason: "paused", error: null, state: null } });
    await vi.waitFor(async () => expect((await runOf(run)).status).toBe("needs_takeover"), PATIENT);
    expect((await tool(token, id, "takeover_claim", { run })).isError).toBe(false);
    expect((await runOf(run)).controller?.name).toBe("anna (bot)");
    // The session knows it holds the run, under the name the server gave.
    const released = await tool(token, id, "takeover_release", { run });
    expect(released, released.text).toMatchObject({ isError: false });
    expect((await runOf(run)).controller).toBeNull();
  });

  it("offer less with only and takeover=off", async () => {
    await start();
    const token = await agentToken();
    await runningRun();
    const id = await session(token, { path: "/api/mcp?only=other&takeover=off" });
    const res = await send({ token, session: id, body: { jsonrpc: "2.0", id: 2, method: "tools/list" } });
    const names = (await answerOf(res)).result?.tools?.map((t) => t.name);
    expect(names).toEqual(["runs_list", "runs_show", "runs_wait", "profiles_list"]);
    expect((await tool(token, id, "takeover_claim", { run: "x" })).isError).toBe(true);
    expect((await tool(token, id, "run_upload-listing", { profile: "acct-a" })).text).toMatch(/Unknown tool/);
  });

  /** A claim an ended session asked for is given back. */
  async function held(token: string, id: string, run: string) {
    const res = await waiting(token, id, "takeover_claim", run);
    await vi.waitFor(async () => expect((await runOf(run)).controlRequest).not.toBeNull(), PATIENT);
    return res;
  }
  const freed = async (run: string) => {
    await vi.waitFor(async () => expect((await runOf(run)).controlRequest).toBeNull(), { timeout: 5_000 });
    await vi.waitFor(() => expect(harness().mcp.sessions.openRequests).toBe(0), PATIENT);
  };

  it("end on DELETE, and give back what they hold", async () => {
    await start();
    const token = await agentToken();
    const run = await runningRun();
    const id = await session(token);
    const res = await held(token, id, run);
    expect((await send({ token, session: id, method: "DELETE" })).status).toBe(200);
    await res.text();
    await freed(run);
    expect((await send({ token, session: id, body: toolCall("runs_list") })).status).toBe(404);
  });

  it.each(["revoked", "disabled", "setting off", "server stopping"])("end when the token is %s while a tool waits", async (how) => {
    const t = await start();
    await t.licensed();
    await t.client.call("users.create", { body: { name: "anna", role: "developer", password: TEST_PASSWORD } });
    const made = await t.anon.call("tokens.create", { body: { name: "bot", scope: "agent", user: "anna", password: TEST_PASSWORD } });
    const run = await runningRun();
    const id = await session(made.token);
    const res = await held(made.token, id, run);
    if (how === "revoked") await t.client.call("tokens.revoke", { params: { id: made.id } });
    if (how === "disabled") await t.client.call("users.update", { params: { name: "anna" }, body: { disabled: true } });
    // No sweep: the change itself ends the sessions.
    if (how === "setting off") await t.client.call("settings.patch", { body: { set: { mcpOverNetwork: false } } });
    if (how === "server stopping") await t.mcp.close();
    // The wait ends with that and no more: a token that is no good any more isn't told what the run is doing.
    expect((await answerOf(res)).error).toEqual({ code: -32000, message: "the MCP session ended" });
    await freed(run);
    expect(t.mcp.sessions.size).toBe(0);
  });

  it("stop waiting when the request is dropped, or cancelled, and are then free for more", async () => {
    await start();
    const token = await agentToken();
    const run = await runningRun();
    const id = await session(token);
    const { openRequests } = harness().mcp.sessions;
    expect(openRequests).toBe(0);
    const dropped = await waiting(token, id, "runs_wait", run);
    await dropped.body?.cancel();
    await vi.waitFor(() => expect(harness().mcp.sessions.openRequests).toBe(0), PATIENT);
    const aborter = new AbortController();
    await waiting(token, id, "runs_wait", run, aborter.signal);
    aborter.abort();
    await vi.waitFor(() => expect(harness().mcp.sessions.openRequests).toBe(0), PATIENT);
    const res = await send({ token, session: id, body: toolCall("runs_wait", { run }, 999) });
    const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 999 } };
    expect((await send({ token, session: id, body: cancel })).status).toBe(202);
    expect(await res.text()).not.toContain("result");
    expect(harness().mcp.sessions.openRequests).toBe(0);
  });

  it("refuse the tools' own requests once the setting is off, however it went off", async () => {
    const t = await start();
    const token = await agentToken();
    const run = await runningRun();
    const id = await session(token);
    const res = await waiting(token, id, "runs_wait", run);
    // Written past the settings route, so that nothing is told of it.
    await t.repos.settings.setGlobal({ ...(await t.repos.settings.getGlobal()), mcpOverNetwork: false });
    expect((await answerOf(res)).result?.content?.[0]?.text).toMatch(/mcpOverNetwork/);
  });

  /** Sessions of this token, each with as many waiting calls as it gets, until no more are taken or there are `most`. */
  async function fill(token: string, run: string, most: number): Promise<Response[]> {
    const open: Response[] = [];
    while (open.length < most) {
      const res = await send({ token, body: INITIALIZE });
      if (res.status === 429) return open;
      await res.text();
      const id = res.headers.get("mcp-session-id") ?? "";
      // All at once, so that none can slip past the count.
      const calls = await Promise.all(
        Array.from({ length: Math.min(MAX_OPEN_PER_SESSION + 1, most - open.length) }, () =>
          send({ token, session: id, body: toolCall("runs_wait", { run }) }),
        ),
      );
      const taken = calls.filter((r) => r.ok);
      expect(calls.filter((r) => !r.ok).every((r) => r.status === 429)).toBe(true);
      expect(taken.length).toBeLessThanOrEqual(MAX_OPEN_PER_SESSION);
      open.push(...taken);
      cancelled.push(...taken.map((r) => () => r.body?.cancel()));
      if (taken.length === 0) return open;
    }
    return open;
  }

  it(`take ${MAX_OPEN_PER_SESSION} requests at once in a session and ${MAX_OPEN_PER_TOKEN} for a token, so another can still work`, async () => {
    await start();
    const token = await agentToken();
    const run = await runningRun();
    const open = await fill(token, run, MAX_OPEN);
    expect(open).toHaveLength(MAX_OPEN_PER_TOKEN);
    const other = await agentToken("other");
    const id = await session(other);
    expect((await tool(other, id, "runs_list")).isError).toBe(false);
    await open.pop()?.body?.cancel();
    await vi.waitFor(() => expect(harness().mcp.sessions.openRequests).toBe(MAX_OPEN_PER_TOKEN - 1), PATIENT);
    await session(token);
  });

  it(`take ${MAX_OPEN} requests at once in all`, async () => {
    await start();
    const run = await runningRun();
    let open = 0;
    for (let i = 0; open < MAX_OPEN; i++) open += (await fill(await agentToken(`bot-${i}`), run, MAX_OPEN - open)).length;
    expect(open).toBe(MAX_OPEN);
    const res = await send({ token: await agentToken("late"), body: INITIALIZE });
    await refused(res, 429, /too many open MCP requests \(at most 100\)/);
  });

  it("never end one that holds a run to make room", async () => {
    const t = await start();
    const token = await agentToken();
    const run = await runningRun();
    const script = t.runProcesses.runs.at(-1);
    script?.emit({ type: "tab", targetId: "tab1" });
    script?.emit({ type: "end", ending: { status: "needs_takeover", reason: "paused", error: null, state: null } });
    await vi.waitFor(async () => expect((await runOf(run)).status).toBe("needs_takeover"), PATIENT);
    // The oldest of all, and thinking: no request open.
    const holder = await session(token);
    expect((await tool(token, holder, "takeover_claim", { run })).isError).toBe(false);
    for (let i = 0; i < MAX_SESSIONS_PER_TOKEN; i++) {
      t.advance(1000);
      await session(token);
    }
    expect(t.mcp.sessions.size).toBe(MAX_SESSIONS_PER_TOKEN);
    expect((await runOf(run)).controller?.name).toBe("bot");
    expect((await tool(token, holder, "takeover_release", { run })).isError).toBe(false);
  });

  it("refuse a second request with the id of one still open", async () => {
    await start();
    const token = await agentToken();
    const run = await runningRun();
    const id = await session(token);
    const res = await send({ token, session: id, body: toolCall("runs_wait", { run }, 5) });
    cancelled.push(() => res.body?.cancel());
    expect((await send({ token, session: id, body: toolCall("runs_wait", { run }, 5) })).status).toBe(400);
  });

  it(`are at most ${MAX_SESSIONS_PER_TOKEN} a token and ${MAX_SESSIONS} in all: the oldest idle one ends`, async () => {
    const t = await start();
    const tokens: string[] = [];
    for (let i = 0; i <= MAX_SESSIONS / MAX_SESSIONS_PER_TOKEN; i++) tokens.push(await agentToken(`bot-${i}`));
    const [first = "", ...rest] = tokens;
    const mine: string[] = [];
    for (let i = 0; i <= MAX_SESSIONS_PER_TOKEN; i++) {
      mine.push(await session(first));
      t.advance(1000);
    }
    expect(t.mcp.sessions.size).toBe(MAX_SESSIONS_PER_TOKEN);
    const status = async (token: string, id: string) => (await send({ token, session: id, method: "DELETE" })).status;
    expect(await status(first, mine[0] ?? "")).toBe(404);
    // 9 more tokens fill the rest; the 201st session ends the oldest of all.
    const last = rest.pop() ?? "";
    for (const token of rest) for (let i = 0; i < MAX_SESSIONS_PER_TOKEN; i++) await session(token);
    expect(t.mcp.sessions.size).toBe(MAX_SESSIONS);
    await session(last);
    expect(t.mcp.sessions.size).toBe(MAX_SESSIONS);
    expect(await status(first, mine[1] ?? "")).toBe(404);
    expect(await status(first, mine[2] ?? "")).toBe(200);
  }, 120_000);

  it("end after half an hour without a request, not while one is open", async () => {
    const t = await start();
    const token = await agentToken();
    const run = await runningRun();
    const id = await session(token);
    const busy = await session(token);
    await waiting(token, busy, "runs_wait", run);
    t.advance(SESSION_IDLE_MS - 1000);
    await t.mcp.sweep();
    expect(t.mcp.sessions.size).toBe(2);
    await tool(token, id, "runs_list");
    t.advance(SESSION_IDLE_MS - 1000);
    await t.mcp.sweep();
    expect(t.mcp.sessions.size).toBe(2);
    t.advance(2000);
    await t.mcp.sweep();
    expect(t.mcp.sessions.size).toBe(1);
    expect((await send({ token, session: id, body: toolCall("runs_list") })).status).toBe(404);
  });
});

describe("over real HTTP, with the official client", () => {
  async function listening() {
    h = await apiHarness({
      remoteAddress: (c) => (c.env && "incoming" in c.env ? getConnInfo(c).remote.address : c.req.header("x-test-ip")),
    });
    const t = h;
    await t.client.call("settings.patch", { body: { set: { remoteApi: true, mcpOverNetwork: true } } });
    const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const s = serve({ fetch: t.app.fetch, hostname: "127.0.0.1", port: 0 }, () => resolve(s));
    });
    cancelled.push(() => {
      if ("closeAllConnections" in server) server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no address");
    return `http://127.0.0.1:${address.port}/api/mcp`;
  }
  async function connect(url: string, token: string, options: ConstructorParameters<typeof McpClient>[1] = {}) {
    const client = new McpClient({ name: "t", version: "1" }, options);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }),
    );
    cancelled.unshift(() => client.close());
    return client;
  }

  it("connects, also when it first asks for a newer version, and calls tools", async () => {
    const url = await listening();
    const token = await agentToken();
    for (const options of [{}, { versionNegotiation: { mode: "auto" as const } }]) {
      const client = await connect(url, token, options);
      expect((await client.listTools()).tools.map((t) => t.name)).toContain("runs_list");
      const result = await client.callTool({ name: "runs_list", arguments: {} });
      expect(result.isError).toBeFalsy();
    }
  });

  it("stops waiting when the connection is lost, and keeps the session", async () => {
    const url = await listening();
    const token = await agentToken();
    const run = await runningRun();
    const client = await connect(url, token);
    await client.listTools();
    const sessions = harness().mcp.sessions;
    // A connection of its own, cut without a word.
    const started = await session(token, { from: { "x-test-ip": "127.0.0.1" } });
    const request = httpRequest(url, {
      method: "POST",
      agent: false,
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "mcp-session-id": started,
      },
    });
    request.on("error", () => {});
    request.end(JSON.stringify(toolCall("takeover_claim", { run })));
    await vi.waitFor(async () => expect((await runOf(run)).controlRequest).not.toBeNull(), PATIENT);
    expect(sessions.openRequests).toBe(1);
    request.destroy();
    await vi.waitFor(() => expect(sessions.openRequests).toBe(0), PATIENT);
    expect(sessions.size).toBe(2);
    expect((await tool(token, started, "runs_list", {}, { from: { "x-test-ip": "127.0.0.1" } })).isError).toBe(false);
  });

  it("ends a waiting call when the token is revoked, and frees the run within 5 seconds", async () => {
    const url = await listening();
    const made = await harness().client.call("tokens.create", { body: { name: "bot", scope: "agent" } });
    const run = await runningRun();
    const client = await connect(url, made.token);
    const call = client.callTool({ name: "takeover_claim", arguments: { run } }, { timeout: 45_000 }).then(
      (r) => JSON.stringify(r),
      (e: Error) => e.message,
    );
    await vi.waitFor(async () => expect((await runOf(run)).controlRequest).not.toBeNull(), PATIENT);
    await harness().client.call("tokens.revoke", { params: { id: made.id } });
    await vi.waitFor(async () => expect((await runOf(run)).controlRequest).toBeNull(), { timeout: 5_000 });
    expect(await call).toMatch(/the MCP session ended/);
    await expect(client.callTool({ name: "runs_list", arguments: {} })).rejects.toThrow();
  });
});
