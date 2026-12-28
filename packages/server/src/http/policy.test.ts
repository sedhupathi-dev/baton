import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type RouteName, routes, WEB_REQUEST_HEADER } from "@baton/shared";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { isAllowedAgentTabUrl, isHttpUrl } from "../runs/agent-urls.ts";
import { type ApiHarness, apiHarness, sampleInfo, TEST_PASSWORD } from "../testing/api-harness.ts";
import { requestFor } from "../testing/route-requests.ts";
import { addLiveRoute } from "./live-route.ts";
import { authorize, type ExtraRouteName, type PolicyRouteName, redactForAgent } from "./policy.ts";
import { LOCAL_ENV, SESSION_COOKIE } from "./web-auth.ts";

let h: ApiHarness | undefined;
afterEach(() => h?.cleanup());

type CallerKind = "none" | "socket" | "web" | "full-token" | "agent-bearer" | "agent-cookie" | "agent-socket";
type Outcome = "allow" | 401 | 403;

/**
 * Expected access for every route of the contract + the three extra HTTP routes.
 * Written out explicitly (never derived from `POLICY`); a missing route fails the test.
 */
const EXPECTED_AGENT: Record<PolicyRouteName, Outcome> = {
  health: "allow",
  status: "allow",
  disk: 403,
  "session.create": 403,
  "session.get": "allow",
  "session.delete": 403,
  "tokens.create": 403,
  "tokens.list": 403,
  "tokens.revoke": 403,
  "settings.get": 403,
  "settings.patch": 403,
  "groups.list": 403,
  "groups.create": 403,
  "groups.get": 403,
  "groups.patch": 403,
  "groups.delete": 403,
  "profiles.list": "allow",
  "profiles.create": 403,
  "profiles.get": 403,
  "profiles.patch": 403,
  "profiles.delete": 403,
  "browser.open": 403,
  "browser.touch": 403,
  "browser.close": 403,
  "browsers.list": 403,
  "events.list": 403,
  "automations.list": "allow",
  "automations.add": 403,
  "automations.get": "allow",
  "automations.reload": 403,
  "automations.delete": 403,
  "runs.start": "allow",
  "runs.manual": "allow",
  "runs.list": "allow",
  "runs.get": "allow",
  "runs.patch": 403,
  "runs.stop": "allow",
  "runs.claim": "allow",
  "runs.touch": "allow",
  "runs.release": "allow",
  "runs.resume": "allow",
  "runs.keep": "allow",
  "runs.park": "allow",
  "runs.page": "allow",
  "runs.secrets": "allow",
  "runs.log": "allow",
  "runs.link": 403,
  "links.list": 403,
  "links.revoke": 403,
  "link.open": 403,
  "link.use": 403,
  "stats.automations": "allow",
  "channels.list": 403,
  "channels.add": 403,
  "channels.change": 403,
  "channels.remove": 403,
  "channels.test": 403,
  "hooks.list": 403,
  "hooks.add": 403,
  "hooks.delete": 403,
  "trash.list": 403,
  "trash.restore": 403,
  "trash.delete": 403,
  "trash.empty": 403,
  "secrets.list": 403,
  "secrets.set": 403,
  "secrets.delete": 403,
  "users.list": 403,
  "users.create": 403,
  "users.update": 403,
  "users.delete": 403,
  "me.get": 403,
  "me.password": 403,
  "licence.get": 403,
  "licence.set": 403,
  "licence.delete": 403,
  "audit.list": 403,
  "audit.check": 403,
  "audit.export": 403,
  "runs.file": 403,
  "live.connect": 403,
  "live.download": 403,
};

const PUBLIC_ROUTES = new Set<PolicyRouteName>(["health", "session.create", "session.get", "tokens.create", "link.open", "link.use"]);

const EXTRA_ROUTES: ExtraRouteName[] = ["runs.file", "live.connect", "live.download", "audit.export"];

describe("policy module (pure)", () => {
  it("is closed by default for unknown routes, prototype keys, and unknown rights", () => {
    expect(authorize("admin", "unknown.route" as PolicyRouteName, {} as never)).toEqual({
      allowed: false,
      reason: expect.any(String),
    });
    expect(authorize("agent", "toString" as PolicyRouteName, {} as never)).toEqual({
      allowed: false,
      reason: expect.any(String),
    });
    expect(authorize("other" as never, "health", {})).toEqual({
      allowed: false,
      reason: expect.any(String),
    });
  });

  it("validates http(s) and tab URLs against odd spellings and dangerous schemes", () => {
    for (const ok of ["http://example.com", "https://app.example.com/path?q=1", "HTTPS://EXAMPLE.COM", "  https://example.com  "]) {
      expect(isHttpUrl(ok), ok).toBe(true);
      expect(isAllowedAgentTabUrl(ok), ok).toBe(true);
    }
    expect(isHttpUrl("about:blank")).toBe(false);
    expect(isAllowedAgentTabUrl("about:blank")).toBe(true);
    expect(isAllowedAgentTabUrl("ABOUT:blank")).toBe(true);

    const bad = [
      "file:///etc/passwd",
      "FILE:///etc/passwd",
      "data:text/html,<h1>hi</h1>",
      "DATA:text/html,hi",
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "  javascript:alert(1)",
      "java\tscript:alert(1)",
      "http\n://example.com",
      "blob:https://example.com/1234",
      "view-source:https://example.com",
      "chrome://settings",
      "chrome-extension://abc/page.html",
      "ftp://example.com/file",
      "about:srcdoc",
      "about:blank#x",
      "/relative/path",
      "",
    ];
    for (const url of bad) {
      expect(isHttpUrl(url), `isHttpUrl(${JSON.stringify(url)})`).toBe(false);
      expect(isAllowedAgentTabUrl(url), `isAllowedAgentTabUrl(${JSON.stringify(url)})`).toBe(false);
    }
  });
});

describe("route × caller access matrix", () => {
  it("covers every route in the contract plus extra HTTP routes", () => {
    const allRoutes: PolicyRouteName[] = [...(Object.keys(routes) as RouteName[]), ...EXTRA_ROUTES];
    const inTable = Object.keys(EXPECTED_AGENT) as PolicyRouteName[];
    expect(inTable.sort()).toEqual(allRoutes.sort());
  });

  it("enforces the exact matrix across all 7 caller types", async () => {
    h = await apiHarness({
      extra: (app, { auth, remoteApi }) => {
        addLiveRoute(app, {
          audit: { record: async () => {}, attempt: async () => {} },
          auth,
          hub: { join: async () => ({ handle: async () => {}, leave: () => {} }), download: async () => null } as never,
          upgradeWebSocket: (() => async (c: { text: (body: string, status: number) => Response }) => c.text("ws-ok", 200)) as never,
          remoteApi,
        });
      },
    });

    await h.client.call("settings.patch", { body: { set: { remoteApi: true } } });
    await h.client.call("groups.create", { body: { name: "team" } });
    await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });

    const fullTok = await h.client.call("tokens.create", { body: { name: "full-net", scope: "full" } });
    const agentTok = await h.client.call("tokens.create", { body: { name: "bot", scope: "agent" } });
    const webLogin = await h.app.request("/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: TEST_PASSWORD }),
    });
    const webCookie = (webLogin.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const agentCookie = `${SESSION_COOKIE}=${agentTok.token}`;

    const callers: CallerKind[] = ["none", "socket", "web", "full-token", "agent-bearer", "agent-cookie", "agent-socket"];
    const allRoutes: PolicyRouteName[] = [...(Object.keys(routes) as RouteName[]), ...EXTRA_ROUTES];

    async function callAs(caller: CallerKind, route: PolicyRouteName): Promise<Response> {
      const req = requestFor(route);
      const headers: Record<string, string> = {};
      if (req.body !== undefined) headers["content-type"] = "application/json";
      let env: typeof LOCAL_ENV | undefined;

      switch (caller) {
        case "none":
          break;
        case "socket":
          env = LOCAL_ENV;
          break;
        case "web":
          headers.cookie = webCookie;
          if (req.method !== "GET") headers[WEB_REQUEST_HEADER] = "1";
          break;
        case "full-token":
          headers.authorization = `Bearer ${fullTok.token}`;
          break;
        case "agent-bearer":
          headers.authorization = `Bearer ${agentTok.token}`;
          break;
        case "agent-cookie":
          headers.cookie = agentCookie;
          if (req.method !== "GET") headers[WEB_REQUEST_HEADER] = "1";
          break;
        case "agent-socket":
          env = LOCAL_ENV;
          headers.authorization = `Bearer ${agentTok.token}`;
          break;
      }

      if (!h) throw new Error("harness missing");
      // A link's button asks for the page's header from everyone, signed in or not.
      if (route === "link.use" || route === "link.open") headers[WEB_REQUEST_HEADER] = "1";
      // Adding a user, making a link and reading the audit log need a licence, and the matrix's own `licence.delete` removes it again.
      if (route === "users.create" || route === "runs.link" || route.startsWith("audit.")) await h.licensed();
      return h.app.request(
        req.path,
        {
          method: req.method,
          headers,
          ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}),
        },
        env,
      );
    }

    for (const route of allRoutes) {
      for (const caller of callers) {
        // `session.delete` revokes the web cookie token, so skip mutating our shared web session until we verify it separately.
        if (route === "session.delete" && caller === "web") continue;
        // `groups.create` / `profiles.create` would conflict on second full caller; use unique names? Not needed: 409 still proves it passed auth+policy!
        const res = await callAs(caller, route);
        let expected: Outcome;
        if (caller === "none") expected = PUBLIC_ROUTES.has(route) ? "allow" : 401;
        else if (caller === "socket" || caller === "web" || caller === "full-token") expected = "allow";
        else expected = EXPECTED_AGENT[route];

        if (expected === 401) {
          expect(res.status, `${caller} -> ${route}`).toBe(401);
        } else if (expected === 403) {
          expect(res.status, `${caller} -> ${route}`).toBe(403);
          const json = (await res.json()) as { error: string; message: string };
          expect(json.error, `${caller} -> ${route}`).toBe("forbidden");
          expect(json.message.length, `${caller} -> ${route}`).toBeGreaterThan(5);
        } else {
          expect([401, 403], `${caller} -> ${route} (got ${res.status})`).not.toContain(res.status);
        }
      }
    }
  }, 30_000);
});

describe("what agent tokens may not read in answers", () => {
  it("knows every allowed route that answers with run details or hooks", () => {
    // A new route that carries these must be handled in `redactForAgent`, then added here.
    const carrying = (Object.keys(routes) as RouteName[]).filter((name) => {
      if (EXPECTED_AGENT[name] !== "allow") return false;
      const schema = JSON.stringify(z.toJSONSchema(routes[name].response, { unrepresentable: "any" }));
      return /"(stack|unfinishedStep|hooks|webhook)":/.test(schema);
    });
    expect(carrying.sort()).toEqual(
      [
        "automations.get",
        "automations.list",
        "runs.claim",
        "runs.get",
        "runs.keep",
        "runs.list",
        "runs.manual",
        "runs.park",
        "runs.release",
        "runs.resume",
        "runs.start",
        "runs.stop",
        "runs.touch",
      ].sort(),
    );
    const run = { id: "r_1", input: "SECRET", state: "SECRET", error: { message: "SECRET" } };
    const automation = { name: "upload-listing", info: { name: "upload-listing", hooks: [{ on: ["run.done"], webhook: "SECRET" }] } };
    for (const name of carrying) {
      const answer =
        name === "runs.list"
          ? { runs: [{ id: "r_1", error: run.error }] }
          : name === "runs.claim"
            ? { claimId: "cl_1", run }
            : name === "automations.list"
              ? [automation]
              : name === "automations.get"
                ? automation
                : run;
      expect(JSON.stringify(redactForAgent(name, answer)), name).not.toContain("SECRET");
    }
  });
});

describe("agent token limits and bypass attempts", () => {
  it("never falls back to full rights on the socket for unknown, malformed, or revoked tokens", async () => {
    h = await apiHarness();
    const agent = await h.client.call("tokens.create", { body: { name: "bot", scope: "agent" } });
    await h.client.call("tokens.revoke", { params: { id: agent.id } });

    for (const headers of [
      { authorization: `Bearer ${agent.token}` },
      { authorization: "Bearer bt_does_not_exist" },
      { authorization: "Bearer " },
      { authorization: "Basic dXNlcjpwYXNz" },
      { cookie: `${SESSION_COOKIE}=${agent.token}` },
      { cookie: `${SESSION_COOKIE}=bt_unknown` },
    ]) {
      const res = await h.app.request("/api/groups", { headers }, LOCAL_ENV);
      expect(res.status, JSON.stringify(headers)).toBe(401);
      // Even public routes refuse a bad bearer on the socket.
      const health = await h.app.request("/api/health", { headers }, LOCAL_ENV);
      expect(health.status, `health ${JSON.stringify(headers)}`).toBe(401);
    }

    // Valid agent token over the socket works even while remoteApi is off, and is still limited!
    const liveAgent = await h.client.call("tokens.create", { body: { name: "bot2", scope: "agent" } });
    const statusRes = await h.app.request("/api/status", { headers: { authorization: `Bearer ${liveAgent.token}` } }, LOCAL_ENV);
    expect(statusRes.status).toBe(200);
    const groupsRes = await h.app.request("/api/groups", { headers: { authorization: `Bearer ${liveAgent.token}` } }, LOCAL_ENV);
    expect(groupsRes.status).toBe(403);
    // Agent token sent as cookie over the socket is also limited.
    const cookieSocketRes = await h.app.request("/api/groups", { headers: { cookie: `${SESSION_COOKIE}=${liveAgent.token}` } }, LOCAL_ENV);
    expect(cookieSocketRes.status).toBe(403);
  });

  it("refuses tokens.create and session.create with an agent token even when the admin password is in the body", async () => {
    h = await apiHarness();
    await h.client.call("settings.patch", { body: { set: { remoteApi: true } } });
    const agent = await h.client.call("tokens.create", { body: { name: "bot", scope: "agent" } });

    const attempts = [
      { headers: { authorization: `Bearer ${agent.token}`, "content-type": "application/json" }, env: undefined },
      { headers: { authorization: `Bearer ${agent.token}`, "content-type": "application/json" }, env: LOCAL_ENV },
      {
        headers: { cookie: `${SESSION_COOKIE}=${agent.token}`, [WEB_REQUEST_HEADER]: "1", "content-type": "application/json" },
        env: undefined,
      },
    ];
    for (const { headers, env } of attempts) {
      const tokRes = await h.app.request(
        "/api/tokens",
        { method: "POST", headers, body: JSON.stringify({ name: "escalated", password: TEST_PASSWORD, scope: "full" }) },
        env,
      );
      expect(tokRes.status).toBe(403);
      const sessRes = await h.app.request(
        "/api/session",
        { method: "POST", headers, body: JSON.stringify({ password: TEST_PASSWORD }) },
        env,
      );
      expect(sessRes.status).toBe(403);
    }
  });

  it("refuses runs.start with hooks or noDefaultHooks, and runs.manual with non-http(s) URLs", async () => {
    h = await apiHarness();
    await h.client.call("groups.create", { body: { name: "team" } });
    await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
    const autoPath = join(h.dir, "auto.ts");
    await writeFile(autoPath, "");
    h.runProcesses.infos.set(autoPath, sampleInfo("upload-listing"));
    await h.client.call("automations.add", { body: { path: autoPath } });
    const agent = await h.client.call("tokens.create", { body: { name: "bot", scope: "agent" } });
    const headers = { authorization: `Bearer ${agent.token}`, "content-type": "application/json" };

    for (const extra of [
      { hooks: [{ on: ["run.done"], command: "echo hi" }] },
      { hooks: [] },
      { noDefaultHooks: true },
      { noDefaultHooks: false },
    ]) {
      const res = await h.app.request(
        "/api/runs",
        { method: "POST", headers, body: JSON.stringify({ automation: "upload-listing", profile: "acct-a", input: {}, ...extra }) },
        LOCAL_ENV,
      );
      expect(res.status, JSON.stringify(extra)).toBe(403);
    }

    for (const url of [
      "file:///etc/passwd",
      "data:text/html,<h1>x</h1>",
      "javascript:alert(1)",
      "blob:https://app.example.com/1",
      "view-source:https://app.example.com",
      "about:blank",
    ]) {
      const res = await h.app.request(
        "/api/manual-runs",
        { method: "POST", headers, body: JSON.stringify({ profile: "acct-a", url }) },
        LOCAL_ENV,
      );
      expect(res.status, url).toBe(403);
    }

    // Allowed: http(s) URL or no URL.
    const ok = await h.app.request(
      "/api/manual-runs",
      { method: "POST", headers, body: JSON.stringify({ profile: "acct-a", url: "HTTPS://app.example.com/page" }) },
      LOCAL_ENV,
    );
    expect(ok.status).toBe(200);
  });

  it("redacts input, state, and error on every run response for agent tokens, while full callers see them", async () => {
    h = await apiHarness();
    await h.client.call("groups.create", { body: { name: "team" } });
    await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
    const autoPath = join(h.dir, "auto.ts");
    await writeFile(autoPath, "");
    h.runProcesses.infos.set(autoPath, sampleInfo("upload-listing"));
    await h.client.call("automations.add", { body: { path: autoPath } });
    const agent = await h.client.call("tokens.create", { body: { name: "bot", scope: "agent" } });
    const agentHeaders = { authorization: `Bearer ${agent.token}`, "content-type": "application/json" };

    const started = await h.client.call("runs.start", {
      body: { automation: "upload-listing", profile: "acct-a", input: { secret: "top-secret-value" } },
    });
    const proc = h.runProcesses.runs.at(-1);
    if (!proc) throw new Error("run process missing");
    proc.emit({ type: "tab", targetId: "tab1" });
    proc.emit({ type: "checkpoint", position: { step: "s1", itemIndex: 0, restarts: 0 }, state: { token: "saved-state" } });
    proc.emit({
      type: "end",
      ending: {
        status: "needs_takeover",
        reason: "sign-in required",
        error: { message: "secret error", step: "s1", url: "https://app.example.com", stack: "Error: secret\n at foo" },
        state: { token: "saved-state" },
      },
    });
    await expect.poll(async () => (await h?.client.call("runs.get", { params: { id: started.id } }))?.status).toBe("needs_takeover");

    // Full caller sees real values and no `redacted` flag.
    const fullRun = await h.client.call("runs.get", { params: { id: started.id } });
    expect(fullRun.input).toEqual({ secret: "top-secret-value" });
    expect(fullRun.state).toEqual({ token: "saved-state" });
    expect(fullRun.error?.message).toBe("secret error");
    expect(fullRun.redacted).toBeUndefined();

    // Agent caller gets null + redacted: true on runs.get, runs.list, runs.claim, runs.touch, runs.release, runs.park.
    const agentGet = await (await h.app.request(`/api/runs/${started.id}`, { headers: agentHeaders }, LOCAL_ENV)).json();
    expect(agentGet).toMatchObject({ id: started.id, input: null, state: null, error: null, redacted: true });

    const agentList = (await (await h.app.request("/api/runs", { headers: agentHeaders }, LOCAL_ENV)).json()) as {
      runs: Array<{ id: string; error: unknown; redacted?: boolean }>;
    };
    expect(agentList.runs[0]).toMatchObject({ id: started.id, error: null, redacted: true });

    const claimed = (await (
      await h.app.request(
        `/api/runs/${started.id}/claim`,
        { method: "POST", headers: agentHeaders, body: JSON.stringify({ as: "bot" }) },
        LOCAL_ENV,
      )
    ).json()) as { claimId: string; run: Record<string, unknown> };
    expect(claimed.run).toMatchObject({ input: null, state: null, error: null, redacted: true });

    const touched = await (
      await h.app.request(
        `/api/runs/${started.id}/touch`,
        { method: "POST", headers: agentHeaders, body: JSON.stringify({ claim: claimed.claimId }) },
        LOCAL_ENV,
      )
    ).json();
    expect(touched).toMatchObject({ input: null, state: null, error: null, redacted: true });

    const released = await (
      await h.app.request(
        `/api/runs/${started.id}/release`,
        { method: "POST", headers: agentHeaders, body: JSON.stringify({ claim: claimed.claimId }) },
        LOCAL_ENV,
      )
    ).json();
    expect(released).toMatchObject({ input: null, state: null, error: null, redacted: true });

    const parked = await (
      await h.app.request(
        `/api/runs/${started.id}/park`,
        { method: "POST", headers: agentHeaders, body: JSON.stringify({ reason: "person needed" }) },
        LOCAL_ENV,
      )
    ).json();
    expect(parked).toMatchObject({ input: null, state: null, error: null, redacted: true });
  });

  it("refuses disallowed page commands alone and inside a batch before the first command runs", async () => {
    h = await apiHarness();
    await h.client.call("groups.create", { body: { name: "team" } });
    await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
    const autoPath = join(h.dir, "auto.ts");
    await writeFile(autoPath, "");
    h.runProcesses.infos.set(autoPath, sampleInfo("upload-listing"));
    await h.client.call("automations.add", { body: { path: autoPath } });
    const agent = await h.client.call("tokens.create", { body: { name: "bot", scope: "agent" } });
    const agentHeaders = { authorization: `Bearer ${agent.token}`, "content-type": "application/json" };

    const started = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    const proc = h.runProcesses.runs.at(-1);
    if (!proc) throw new Error("run process missing");
    proc.emit({ type: "tab", targetId: "tab1" });
    proc.emit({ type: "end", ending: { status: "needs_takeover", reason: "paused", error: null, state: null } });
    await expect.poll(async () => (await h?.client.call("runs.get", { params: { id: started.id } }))?.status).toBe("needs_takeover");

    const { claimId } = await h.client.call("runs.claim", { params: { id: started.id }, body: { as: "bot" } });
    const countBefore = h.runProcesses.runs.length;

    const disallowed = [
      { kind: "eval", code: "return document.cookie" },
      { kind: "action", name: "doThing" },
      { kind: "goto", url: "file:///etc/passwd" },
      { kind: "goto", url: "javascript:alert(1)" },
      { kind: "goto", url: "data:text/html,hi" },
      { kind: "goto", url: "blob:https://app.example.com/1" },
      { kind: "goto", url: "view-source:https://app.example.com" },
      { kind: "goto", url: "about:blank" },
      // Inside a batch after a valid command: must fail before any tool process starts!
      { kind: "batch", commands: [{ kind: "snapshot" }, { kind: "goto", url: "javascript:alert(1)" }] },
      { kind: "batch", commands: [{ kind: "snapshot" }, { kind: "upload", target: { selector: "input" }, files: ["/etc/passwd"] }] },
    ];

    for (const command of disallowed) {
      const res = await h.app.request(
        `/api/runs/${started.id}/page`,
        { method: "POST", headers: agentHeaders, body: JSON.stringify({ claim: claimId, command }) },
        LOCAL_ENV,
      );
      expect(res.status, JSON.stringify(command)).toBe(403);
    }
    // No page-tool process was ever started for any of those refused commands (including the batches).
    expect(h.runProcesses.runs.length).toBe(countBefore);

    // `fillSecret` is allowed by policy for agent tokens (alone and inside a batch).
    expect(
      authorize("agent", "runs.page", {
        params: { id: started.id },
        body: { claim: claimId, command: { kind: "fillSecret", target: { label: "Password" }, secret: "login-pw" } },
      }),
    ).toEqual({ allowed: true });
    expect(
      authorize("agent", "runs.page", {
        params: { id: started.id },
        body: {
          claim: claimId,
          command: {
            kind: "batch",
            commands: [
              { kind: "fill", target: { label: "Username" }, value: "demo" },
              { kind: "fillSecret", target: { label: "Password" }, secret: "login-pw" },
            ],
          },
        },
      }),
    ).toEqual({ allowed: true });
  });
});
