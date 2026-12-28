/** What each role may do: the whole table, then the rights as real requests. */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Client, mayCall, type RouteName, routes, WEB_REQUEST_HEADER } from "@baton/shared";
import { Hono } from "hono";
import type { WSEvents } from "hono/ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { authService } from "../auth/service.ts";
import { runFolder } from "../runs/files.ts";
import { type ApiHarness, apiHarness, sampleInfo, TEST_PASSWORD } from "../testing/api-harness.ts";
import { addLiveRoute } from "./live-route.ts";
import { authorize, type PolicyRouteName, type Rights } from "./policy.ts";
import { LOCAL_ENV } from "./web-auth.ts";

type Cell = "yes" | "no" | "own" | "limited";
const ROLES = ["admin", "developer", "operator", "agent"] as const satisfies Rights[];

/**
 * admin, developer, operator, agent. `own`: one's own tokens and sessions (an operator: sessions). `limited`: only
 * without hooks, or only page commands that can't run code. Written out by hand, never derived from the policy.
 */
const TABLE: Record<PolicyRouteName, [Cell, Cell, Cell, Cell]> = {
  health: ["yes", "yes", "yes", "yes"],
  status: ["yes", "yes", "yes", "yes"],
  disk: ["yes", "yes", "no", "no"],

  "session.create": ["yes", "yes", "yes", "no"],
  "session.get": ["yes", "yes", "yes", "yes"],
  "session.delete": ["yes", "yes", "yes", "no"],
  "tokens.create": ["yes", "yes", "no", "no"],
  "tokens.list": ["yes", "own", "own", "no"],
  "tokens.revoke": ["yes", "own", "own", "no"],

  "users.list": ["yes", "no", "no", "no"],
  "users.create": ["yes", "no", "no", "no"],
  "users.update": ["yes", "no", "no", "no"],
  "users.delete": ["yes", "no", "no", "no"],
  "me.get": ["yes", "yes", "yes", "no"],
  "me.password": ["yes", "yes", "yes", "no"],

  "licence.get": ["yes", "no", "no", "no"],
  "licence.set": ["yes", "no", "no", "no"],
  "licence.delete": ["yes", "no", "no", "no"],
  "settings.get": ["yes", "no", "no", "no"],
  "settings.patch": ["yes", "no", "no", "no"],
  "channels.list": ["yes", "no", "no", "no"],
  "channels.add": ["yes", "no", "no", "no"],
  "channels.change": ["yes", "no", "no", "no"],
  "channels.remove": ["yes", "no", "no", "no"],
  "channels.test": ["yes", "no", "no", "no"],
  "hooks.list": ["yes", "no", "no", "no"],
  "hooks.add": ["yes", "no", "no", "no"],
  "hooks.delete": ["yes", "no", "no", "no"],
  "trash.list": ["yes", "no", "no", "no"],
  "trash.restore": ["yes", "no", "no", "no"],
  "trash.delete": ["yes", "no", "no", "no"],
  "trash.empty": ["yes", "no", "no", "no"],

  "groups.list": ["yes", "yes", "no", "no"],
  "groups.create": ["yes", "yes", "no", "no"],
  "groups.get": ["yes", "yes", "no", "no"],
  "groups.patch": ["yes", "yes", "no", "no"],
  "groups.delete": ["yes", "yes", "no", "no"],
  "profiles.list": ["yes", "yes", "yes", "yes"],
  "profiles.create": ["yes", "yes", "no", "no"],
  "profiles.get": ["yes", "yes", "no", "no"],
  "profiles.patch": ["yes", "yes", "no", "no"],
  "profiles.delete": ["yes", "yes", "no", "no"],
  "automations.list": ["yes", "yes", "yes", "yes"],
  "automations.add": ["yes", "yes", "no", "no"],
  "automations.get": ["yes", "yes", "yes", "yes"],
  "automations.reload": ["yes", "yes", "no", "no"],
  "automations.delete": ["yes", "yes", "no", "no"],
  "secrets.list": ["yes", "yes", "no", "no"],
  "secrets.set": ["yes", "yes", "no", "no"],
  "secrets.delete": ["yes", "no", "no", "no"],
  "events.list": ["yes", "yes", "no", "no"],
  "stats.automations": ["yes", "yes", "no", "yes"],
  "browser.open": ["yes", "yes", "no", "no"],
  "browser.touch": ["yes", "yes", "no", "no"],
  "browser.close": ["yes", "yes", "no", "no"],
  "browsers.list": ["yes", "yes", "no", "no"],

  "runs.start": ["yes", "yes", "limited", "limited"],
  "runs.manual": ["yes", "yes", "no", "limited"],
  "runs.patch": ["yes", "yes", "no", "no"],
  "runs.list": ["yes", "yes", "yes", "yes"],
  "runs.get": ["yes", "yes", "yes", "yes"],
  "runs.stop": ["yes", "yes", "yes", "yes"],
  "runs.claim": ["yes", "yes", "yes", "yes"],
  "runs.touch": ["yes", "yes", "yes", "yes"],
  "runs.release": ["yes", "yes", "yes", "yes"],
  "runs.resume": ["yes", "yes", "yes", "yes"],
  "runs.keep": ["yes", "yes", "yes", "yes"],
  "runs.park": ["yes", "yes", "yes", "yes"],
  "runs.page": ["yes", "yes", "limited", "limited"],
  "runs.secrets": ["yes", "yes", "yes", "yes"],
  "runs.log": ["yes", "yes", "yes", "yes"],
  "runs.link": ["yes", "yes", "yes", "no"],
  "links.list": ["yes", "no", "no", "no"],
  "links.revoke": ["yes", "no", "no", "no"],
  "link.open": ["yes", "yes", "yes", "no"],
  "link.use": ["yes", "yes", "yes", "no"],

  "audit.list": ["yes", "no", "no", "no"],
  "audit.check": ["yes", "no", "no", "no"],
  "audit.export": ["yes", "no", "no", "no"],

  "runs.file": ["yes", "yes", "limited", "limited"],
  "live.connect": ["yes", "yes", "yes", "no"],
  "live.download": ["yes", "yes", "yes", "no"],
};

/** An input that a `limited` rule refuses, and that everyone with "yes" may send. */
const REFUSED_WHEN_LIMITED: Partial<Record<PolicyRouteName, unknown>> = {
  "runs.start": { body: { hooks: [] } },
  "runs.manual": { body: { url: "file:///etc/hostname" } },
  "runs.page": { body: { command: { kind: "eval", code: "1" } } },
  "runs.file": { name: "step.png" },
};
const HARMLESS: Partial<Record<PolicyRouteName, unknown>> = {
  "runs.start": { body: {} },
  "runs.manual": { body: {} },
  "runs.page": { body: { command: { kind: "snapshot" } } },
  "runs.file": { name: "agent-1.png" },
};

describe("every route × every role", () => {
  it("lists every route of the contract", () => {
    const all = [...(Object.keys(routes) as RouteName[]), "runs.file", "live.connect", "live.download", "audit.export"];
    expect(Object.keys(TABLE).sort()).toEqual(all.sort());
  });

  it.each(Object.entries(TABLE) as [PolicyRouteName, Cell[]][])("%s", (route, cells) => {
    ROLES.forEach((role, i) => {
      const may = (input: unknown) => authorize(role, route, input as never).allowed;
      const cell = cells[i];
      const allowed = may(HARMLESS[route] ?? {});
      expect(allowed, role).toBe(cell !== "no");
      const refused = REFUSED_WHEN_LIMITED[route];
      if (allowed && refused) expect(may(refused), `${role}, limited`).toBe(cell !== "limited");
    });
  });

  // The web UI reads the shared names to know what to show; they must say what the server does.
  it.each(Object.keys(TABLE) as PolicyRouteName[])("shares what it decides about %s with the web UI", (route) => {
    for (const rights of ["none", ...ROLES] as const)
      expect(mayCall(rights, route), rights).toBe(authorize(rights, route, (HARMLESS[route] ?? {}) as never).allowed);
  });
});

const PASSWORD = "a made up password";
const SITE = "https://app.example.com";

describe("an operator and a developer, with real requests", { timeout: 60_000 }, () => {
  let h: ApiHarness;
  const signIn = async (user: string, password = PASSWORD) => {
    const res = await h.app.request("/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user, password }),
    });
    const cookie = res.headers.get("set-cookie")?.match(/baton_session=([^;]+)/)?.[1];
    if (!cookie) throw new Error(`no session: ${res.status} ${await res.text()}`);
    return cookie;
  };
  /** A signed-in browser: its session token, sent as a bearer for brevity (rights belong to the token). */
  const browserOf = async (user: string): Promise<Client> => h.as(await signIn(user));

  /** A manual run that waits for someone, as the run process would leave it. */
  const waitingRun = async (client: Client) => {
    const run = await client.call("runs.manual", { body: { profile: "acct-a", url: SITE } });
    await expect.poll(() => h.runProcesses.runs.length).toBeGreaterThan(0);
    const process = h.runProcesses.runs.at(-1);
    process?.emit({ type: "tab", targetId: "tab1" });
    process?.emit({ type: "end", ending: { status: "needs_takeover", reason: "paused", error: null, state: null } });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: run.id } })).status).toBe("needs_takeover");
    return run;
  };

  beforeEach(async () => {
    h = await apiHarness();
    await h.licensed();
    await h.client.call("users.create", { body: { name: "Olive", role: "operator", password: PASSWORD } });
    await h.client.call("users.create", { body: { name: "dev", role: "developer", password: PASSWORD } });
    await h.client.call("groups.create", { body: { name: "team" } });
    await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
  });
  afterEach(() => h.cleanup());

  it("says who is signed in", async () => {
    const olive = await browserOf("olive"); // without regard to case
    expect(await olive.call("session.get")).toEqual({ signedIn: true, name: "Olive", role: "operator" });
    expect(await olive.call("me.get")).toEqual({ name: "Olive", role: "operator" });
  });

  it("lets an operator take over a run, see it cleaned, and no more", async () => {
    const run = await waitingRun(h.client);
    const olive = await browserOf("Olive");

    expect((await olive.call("status")).version).toBeDefined();
    expect((await olive.call("runs.list")).runs[0]).toMatchObject({ redacted: true });
    expect(await olive.call("runs.get", { params: { id: run.id } })).toMatchObject({ redacted: true, input: null, state: null });
    expect((await olive.call("runs.log", { params: { id: run.id } })).lines).toBeDefined();
    const claimed = await olive.call("runs.claim", { params: { id: run.id }, body: { as: "someone else" } });
    expect(claimed.run).toMatchObject({ redacted: true, controller: { name: "Olive" } });
    const claim = claimed.claimId;
    await olive.call("runs.touch", { params: { id: run.id }, body: { claim } });
    expect(await olive.call("runs.secrets", { params: { id: run.id } })).toEqual([]);
    for (const command of [
      { kind: "eval", code: "1" },
      { kind: "goto", url: "file:///etc/hostname" },
    ] as const)
      await expect(olive.call("runs.page", { params: { id: run.id }, body: { claim, command } })).rejects.toMatchObject({
        code: "forbidden",
      });
    // Of the run's files, only pictures they took (this run has none: 404), and only while they hold the run.
    const token = await signIn("Olive");
    const file = async (name: string, held?: string) =>
      (
        await h.app.request(`/api/runs/${run.id}/files/${name}`, {
          headers: { cookie: `baton_session=${token}`, ...(held && { "x-baton-claim": held }) },
        })
      ).status;
    expect(await file("agent-1.png", claim)).toBe(404);
    expect(await file("agent-1.png")).toBe(403);
    expect(await file("agent-1.png", "cl_other")).toBe(409);
    expect(await file("step.png", claim)).toBe(403);
    expect(await file("log.jsonl", claim)).toBe(403);
    await olive.call("runs.release", { params: { id: run.id }, body: { claim } });
    expect(await file("agent-1.png", claim)).toBe(403);
    const events = (await h.client.call("events.list", {})).filter((e) => e.type.startsWith("run."));
    expect(events.find((e) => e.type === "run.claimed")?.data.by).toBe("Olive");
    expect((await olive.call("runs.stop", { params: { id: run.id } })).redacted).toBe(true);

    const refused = [
      olive.call("runs.manual", { body: { profile: "acct-a", url: SITE } }),
      olive.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {}, hooks: [] } }),
      olive.call("profiles.get", { params: { name: "acct-a" } }),
      olive.call("automations.reload", { params: { name: "upload-listing" } }),
      olive.call("secrets.list", {}),
      olive.call("events.list", {}),
      olive.call("settings.get"),
      olive.call("users.list"),
      olive.call("tokens.create", { body: { name: "more" } }),
    ];
    for (const call of refused) await expect(call).rejects.toMatchObject({ code: "forbidden" });
    await expect(h.anon.call("tokens.create", { body: { name: "more", user: "Olive", password: PASSWORD } })).rejects.toThrow(
      /operators can't create tokens/,
    );
  });

  it("lets an operator see the names to start a run with, cleaned as for agents", async () => {
    const path = join(h.dir, "auto.ts");
    await writeFile(path, "");
    const hooks = [{ on: ["run.done" as const], webhook: "https://hooks.example.com/T0KEN" }];
    h.runProcesses.infos.set(path, { ...sampleInfo("upload-listing"), hooks });
    await h.client.call("automations.add", { body: { path } });
    await h.client.call("secrets.set", { body: { name: "pw", group: "team", value: "auto.ts" } });
    const olive = await browserOf("Olive");
    const agent = h.as((await h.client.call("tokens.create", { body: { name: "bot", scope: "agent" } })).token);

    const profiles = await olive.call("profiles.list", {});
    expect(profiles.map((p) => p.name)).toEqual(["acct-a"]);
    expect(profiles).toEqual(await agent.call("profiles.list", {}));
    const list = await olive.call("automations.list");
    expect(list).toEqual(await agent.call("automations.list"));
    const one = await olive.call("automations.get", { params: { name: "upload-listing" } });
    expect(one).toEqual(await agent.call("automations.get", { params: { name: "upload-listing" } }));
    expect(list[0]?.info?.hooks).toEqual([]);
    expect(one.path).toContain("[secret]");
    expect(JSON.stringify([list, one])).not.toContain("T0KEN");
    expect((await h.client.call("automations.get", { params: { name: "upload-listing" } })).info?.hooks).toHaveLength(1);
  });

  it("lets an operator start, park and resume runs, change their password and sign out", async () => {
    const path = join(h.dir, "auto.ts");
    await writeFile(path, "");
    h.runProcesses.infos.set(path, sampleInfo("upload-listing"));
    await h.client.call("automations.add", { body: { path } });
    const olive = await browserOf("Olive");

    const started = await olive.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: { a: 1 } } });
    expect(started).toMatchObject({ redacted: true, input: null });
    await olive.call("runs.stop", { params: { id: started.id } });

    const run = await waitingRun(h.client);
    const { claimId } = await olive.call("runs.claim", { params: { id: run.id }, body: { as: "x" } });
    // Past the policy: what refuses these is the run, which has no such claim or condition.
    const params = { id: run.id };
    for (const call of [
      olive.call("runs.page", { params, body: { claim: "cl_other", command: { kind: "snapshot" } } }),
      olive.call("runs.keep", { params, body: { claim: claimId } }),
    ])
      await expect(call).rejects.toMatchObject({ code: "conflict" });
    expect((await olive.call("runs.park", { params, body: { claim: claimId } })).redacted).toBe(true);
    expect((await olive.call("runs.resume", { params, body: {} })).redacted).toBe(true);

    await olive.call("me.password", { body: { old: PASSWORD, password: "a new password" } });
    // Signing out is for the browser's cookie.
    const headers = { cookie: `baton_session=${await signIn("Olive", "a new password")}`, [WEB_REQUEST_HEADER]: "1" };
    expect((await h.app.request("/api/session", { method: "DELETE", headers })).status).toBe(200);
    expect(await (await h.app.request("/api/session", { headers })).json()).toEqual({ signedIn: false });
  });

  it("names a developer's token with the user, and keeps their agent token an agent token", async () => {
    const { token } = await h.anon.call("tokens.create", { body: { name: "laptop", user: "dev", password: PASSWORD } });
    const dev = h.as(token);
    const run = await waitingRun(dev);
    expect((await dev.call("runs.claim", { params: { id: run.id }, body: { as: "x" } })).run.controller?.name).toBe("dev (laptop)");
    expect((await dev.call("secrets.list", {})).length).toBe(0);
    await expect(dev.call("settings.get")).rejects.toMatchObject({ code: "forbidden" });
    await expect(dev.call("users.list")).rejects.toMatchObject({ code: "forbidden" });

    const agent = h.as((await dev.call("tokens.create", { body: { name: "helper", scope: "agent" } })).token);
    await expect(agent.call("secrets.list", {})).rejects.toMatchObject({ code: "forbidden" });
    await expect(agent.call("groups.list")).rejects.toMatchObject({ code: "forbidden" });
    // Nor does an admin's.
    const own = h.as((await h.client.call("tokens.create", { body: { name: "bot", scope: "agent" } })).token);
    await expect(own.call("users.list")).rejects.toMatchObject({ code: "forbidden" });
  });

  it("shows and revokes only one's own tokens and sessions", async () => {
    const olive = await browserOf("Olive");
    const devBrowser = await browserOf("dev");
    const laptop = await devBrowser.call("tokens.create", { body: { name: "laptop" } });
    const everyone = await h.client.call("tokens.list");

    const mine = await devBrowser.call("tokens.list");
    expect(mine.map((t) => t.name).sort()).toEqual(["laptop", "web · browser"]);
    const hers = await olive.call("tokens.list");
    expect(hers).toHaveLength(1);
    expect(everyone.length).toBeGreaterThan(mine.length + hers.length);

    const others = everyone.filter((t) => !mine.some((m) => m.id === t.id));
    for (const t of others)
      await expect(devBrowser.call("tokens.revoke", { params: { id: t.id } })).rejects.toMatchObject({ code: "not_found" });
    await expect(olive.call("tokens.revoke", { params: { id: laptop.id } })).rejects.toMatchObject({ code: "not_found" });
    expect(await h.client.call("tokens.list")).toHaveLength(everyone.length);
    await olive.call("tokens.revoke", { params: { id: hers[0]?.id ?? "" } });
    await expect(olive.call("status")).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("changes one's own password, signing out the other browsers", async () => {
    const [here, there] = [await signIn("dev"), await signIn("dev")];
    const me = h.as(here);
    await expect(me.call("me.password", { body: { old: "not this one", password: "a new password" } })).rejects.toMatchObject({
      code: "forbidden",
    });
    await me.call("me.password", { body: { old: PASSWORD, password: "a new password" } });
    expect(await me.call("me.get")).toMatchObject({ name: "dev" });
    await expect(h.as(there).call("me.get")).rejects.toMatchObject({ code: "unauthorized" });
    await expect(signIn("dev")).rejects.toThrow(/401/);
    await signIn("dev", "a new password");
  });

  it("signs a user out when an admin changes their role or password", async () => {
    for (const change of [{ role: "developer" as const }, { password: "a new password" }]) {
      const olive = await browserOf("Olive");
      await h.client.call("users.update", { params: { name: "Olive" }, body: change });
      await expect(olive.call("me.get")).rejects.toMatchObject({ code: "unauthorized" });
    }
  });

  it("stops every token of a disabled or deleted user at their next request", async () => {
    const session = await browserOf("dev");
    const token = h.as((await session.call("tokens.create", { body: { name: "laptop" } })).token);
    await h.client.call("users.update", { params: { name: "dev" }, body: { disabled: true } });
    for (const client of [session, token]) await expect(client.call("status")).rejects.toMatchObject({ code: "unauthorized" });
    await h.client.call("users.update", { params: { name: "dev" }, body: { disabled: false } });
    await token.call("status");
    await h.client.call("users.delete", { params: { name: "dev" } });
    await expect(token.call("status")).rejects.toMatchObject({ code: "unauthorized" });
    expect((await h.client.call("tokens.list")).map((t) => t.name)).not.toContain("laptop");
  });

  it("keeps one admin when two remove each other at once", async () => {
    await h.client.call("users.create", { body: { name: "boss", role: "admin", password: PASSWORD } });
    const changes = [{ role: "developer" }, { disabled: true }] as const;
    for (const change of changes) {
      const [admin, boss] = [h.as(await signIn("admin", TEST_PASSWORD)), h.as(await signIn("boss"))];
      const results = await Promise.allSettled([
        admin.call("users.update", { params: { name: "boss" }, body: change }),
        boss.call("users.update", { params: { name: "admin" }, body: change }),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect((await h.users.list()).filter((u) => u.role === "admin" && !u.disabled)).toHaveLength(1);
      for (const name of ["admin", "boss"]) await h.users.update(name, { role: "admin", disabled: false });
    }
    // Both past the policy check before either has changed anything: the check inside the change decides.
    const results = await Promise.allSettled([h.users.delete("admin"), h.users.delete("boss")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await h.users.list()).toHaveLength(3);
  });

  it("never leaves no admin", async () => {
    for (const call of [
      h.client.call("users.delete", { params: { name: "admin" } }),
      h.client.call("users.update", { params: { name: "admin" }, body: { disabled: true } }),
      h.client.call("users.update", { params: { name: "ADMIN" }, body: { role: "operator" } }),
    ])
      await expect(call).rejects.toThrow(/last admin/);
  });
});

describe("signing in", { timeout: 60_000 }, () => {
  let h: ApiHarness;
  beforeEach(async () => {
    h = await apiHarness();
    await h.licensed();
  });
  afterEach(() => h.cleanup());

  it("means admin without a name only while that's the only user", async () => {
    await h.auth.signIn(undefined, TEST_PASSWORD);
    await h.users.create({ name: "olive", role: "operator", password: PASSWORD });
    await expect(h.auth.signIn(undefined, TEST_PASSWORD)).rejects.toMatchObject({
      message: "sign in with your name",
      details: { needsName: true },
    });
    await h.auth.signIn("admin", TEST_PASSWORD);
  });

  it("answers a wrong name, a wrong password and a disabled user alike, in about the same time", async () => {
    await h.users.create({ name: "olive", role: "operator", password: PASSWORD });
    await h.users.create({ name: "gone", role: "operator", password: PASSWORD });
    await h.users.update("gone", { disabled: true });
    const tries = { wrongName: ["nobody", PASSWORD], wrongPassword: ["olive", "not this one"], disabled: ["gone", PASSWORD] } as const;
    const medians: number[] = [];
    for (const [name, password] of Object.values(tries)) {
      const times: number[] = [];
      for (let i = 0; i < 5; i++) {
        const start = performance.now();
        await expect(h.auth.signIn(name, password)).rejects.toMatchObject({ code: "unauthorized", message: "wrong name or password" });
        times.push(performance.now() - start);
      }
      medians.push(times.sort((a, b) => a - b)[2] ?? 0);
    }
    // Without the check against a stand-in hash, the wrong name would be a hundred times faster.
    expect(Math.min(...medians)).toBeGreaterThan(Math.max(...medians) / 4);
  });
});

describe("a user changed while their password is being checked", { timeout: 60_000 }, () => {
  let h: ApiHarness;
  beforeEach(async () => {
    h = await apiHarness();
    await h.licensed();
    await h.users.create({ name: "dev", role: "developer", password: PASSWORD });
  });
  afterEach(() => h.cleanup());

  /** Signs in with `change` happening between the password check and the creation of the token. */
  function signingIn(change: () => Promise<unknown>, kind: "api" | "session") {
    const audit = {
      ...h.audit,
      change: async <T>(fn: Parameters<typeof h.audit.change<T>>[0]): Promise<T> => {
        await change();
        return h.audit.change(fn);
      },
    };
    const licence = { has: () => true, seats: () => null };
    const auth = authService(h.repos, { now: () => new Date() }, licence, audit);
    return auth.signInAndCreate("dev", PASSWORD, { name: "late", kind });
  }

  it.each(["api", "session"] as const)("leaves no %s token behind a new password, disabling or deleting", async (kind) => {
    const changes = [
      () => h.users.update("dev", { password: "a new password" }),
      () => h.users.update("dev", { disabled: true }),
      () => h.users.delete("dev"),
    ];
    for (const change of changes) {
      await expect(signingIn(change, kind)).rejects.toMatchObject({ code: "unauthorized", message: "wrong name or password" });
      expect((await h.client.call("tokens.list")).map((t) => t.name)).not.toContain("late");
      if ((await h.users.list()).some((u) => u.name === "dev")) await h.users.delete("dev");
      await h.users.create({ name: "dev", role: "developer", password: PASSWORD });
    }
  });

  it("goes by the role at the time the token is made", async () => {
    await expect(signingIn(() => h.users.update("dev", { role: "operator" }), "api")).rejects.toThrow(/operators can't create tokens/);
    expect((await h.client.call("tokens.list")).map((t) => t.name)).not.toContain("late");
    // A browser an operator may have.
    await signingIn(async () => {}, "session");
  });
});

describe("the licence", { timeout: 60_000 }, () => {
  let h: ApiHarness;
  beforeEach(async () => {
    h = await apiHarness();
  });
  afterEach(() => h.cleanup());
  const add = (name: string, role: "admin" | "developer" | "operator" = "developer") =>
    h.client.call("users.create", { body: { name, role, password: PASSWORD } });
  const DAY = 24 * 60 * 60 * 1000;

  it("refuses a second user without one", async () => {
    await expect(add("dev")).rejects.toThrow(/needs a team licence/);
    await expect(add("boss", "admin")).rejects.toThrow(/needs a team licence/);
    expect(await h.client.call("users.list")).toHaveLength(1);
  });

  it("allows no more enabled users than it has seats", async () => {
    await h.licensed({ seats: 2 });
    await add("dev");
    await expect(add("olive", "operator")).rejects.toThrow(/all 2 seats/);
    await h.client.call("users.update", { params: { name: "dev" }, body: { disabled: true } });
    await add("olive", "operator");
    await expect(h.client.call("users.update", { params: { name: "dev" }, body: { disabled: false } })).rejects.toThrow(/all 2 seats/);
  });

  it.each([
    ["expired", async () => h.advance(365 * DAY)],
    ["removed", async () => void (await h.client.call("licence.delete"))],
  ])("once %s, keeps everyone but adds no one and lets only admins in, and says why", async (_, end) => {
    await h.licensed();
    await add("dev");
    await add("boss", "admin");
    const { token } = await h.anon.call("tokens.create", { body: { name: "laptop", user: "dev", password: PASSWORD } });
    await h.as(token).call("status");

    await end();
    await expect(add("late")).rejects.toThrow(/needs a team licence/);
    await expect(h.auth.signIn("dev", PASSWORD)).rejects.toThrow(/licence has ended: only admins can sign in/);
    await expect(h.auth.signIn("dev", "not this one")).rejects.toThrow("wrong name or password");
    await expect(h.as(token).call("status")).rejects.toThrow(/only admins can sign in/);
    await h.auth.signIn("boss", PASSWORD);
    expect(await h.client.call("users.list")).toHaveLength(3);
    // A new one brings them back.
    await h.licensed({ expiresAt: "2030-01-01T00:00:00.000Z" });
    await h.as(token).call("status");
  });

  it.each([
    ["expired", async () => h.advance(365 * DAY)],
    ["removed", async () => void (await h.client.call("licence.delete"))],
  ])("once %s, makes nobody an admin or enabled again while another user is enabled", async (_, end) => {
    await h.licensed();
    await add("dev");
    await add("gone", "operator");
    await add("spare", "admin");
    for (const name of ["gone", "spare"]) await h.users.update(name, { disabled: true });
    await end();

    const change = (name: string, body: { role?: "admin" | "operator"; disabled?: boolean }) =>
      h.client.call("users.update", { params: { name }, body });
    const refused = { code: "forbidden", message: expect.stringMatching(/team licence.*way around/) };
    await expect(change("dev", { role: "admin" })).rejects.toMatchObject(refused);
    await expect(change("gone", { role: "admin" })).rejects.toMatchObject(refused);
    await expect(change("gone", { disabled: false })).rejects.toMatchObject(refused);
    await expect(change("spare", { disabled: false })).rejects.toMatchObject(refused);
    // What doesn't let more people in is still fine.
    await change("admin", { role: "admin", disabled: false });
    await change("dev", { role: "operator" });
    await change("dev", { disabled: true });
    expect((await h.users.list()).filter((u) => !u.disabled).map((u) => u.name)).toEqual(["admin"]);
    // Alone, and still nobody comes back: there's always the admin who is asking.
    await expect(change("spare", { disabled: false })).rejects.toMatchObject(refused);
    await h.licensed({ expiresAt: "2030-01-01T00:00:00.000Z" });
    await change("spare", { disabled: false });
    await change("dev", { role: "admin", disabled: false });
  });

  it("tells a signed-in browser why it is kept out, and still lets an admin sign in on it", async () => {
    await h.licensed();
    await add("dev");
    const signIn = (user: string, password: string, cookie = "") =>
      h.app.request("/api/session", {
        method: "POST",
        headers: { "content-type": "application/json", [WEB_REQUEST_HEADER]: "1", cookie },
        body: JSON.stringify({ user, password }),
      });
    const cookie = (await signIn("dev", PASSWORD)).headers.get("set-cookie")?.split(";")[0] ?? "";
    await h.client.call("licence.delete");

    const res = await h.app.request("/api/status", { headers: { cookie } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ message: expect.stringMatching(/licence has ended/), details: { shutOut: true } });
    expect((await h.app.request("/api/status", { headers: { cookie: "baton_session=bt_nothing" } })).status).toBe(401);
    expect((await signIn("admin", TEST_PASSWORD, cookie)).status).toBe(200);
  });

  it("goes on as before in the grace days", async () => {
    await h.licensed();
    await add("dev");
    h.advance(Date.parse("2027-11-02T00:00:00.000Z") - Date.parse("2026-11-22T10:00:00.000Z"));
    expect(h.licence.status().state).toBe("grace");
    await h.auth.signIn("dev", PASSWORD);
    await add("olive", "operator");
  });
});

describe("an open live view", { timeout: 60_000 }, () => {
  let h: ApiHarness;
  beforeEach(async () => {
    h = await apiHarness();
    await h.licensed();
    await h.users.create({ name: "dev", role: "developer", password: PASSWORD });
  });
  afterEach(() => h.cleanup());

  /** A live view with the test playing the connection. */
  async function view(token: string) {
    let events: WSEvents<WebSocket> = {};
    const seen = { handled: 0, left: 0, closed: [] as (string | undefined)[], viewer: "" };
    const app = new Hono();
    addLiveRoute(app, {
      audit: h.audit,
      auth: h.auth,
      remoteApi: async () => false,
      hub: {
        join: async (_profile: string, viewer: { name: string }) => {
          seen.viewer = viewer.name;
          return { handle: async () => void seen.handled++, leave: () => void seen.left++ };
        },
      } as never,
      upgradeWebSocket: ((create: (c: unknown) => WSEvents<WebSocket>) => (c: { text: (t: string) => Response }) => {
        events = create(c);
        return c.text("upgraded");
      }) as never,
    });
    const res = await app.request("/api/live/acct-a", { headers: { authorization: `Bearer ${token}` } }, LOCAL_ENV);
    expect(res.status).toBe(200);
    const ws = { send: () => {}, close: (_code: number, reason?: string) => void seen.closed.push(reason) } as never;
    events.onOpen?.(new Event("open"), ws);
    await expect.poll(() => seen.viewer).not.toBe("");
    const paste = () => events.onMessage?.(new MessageEvent("message", { data: JSON.stringify({ type: "paste", text: "a" }) }), ws);
    return { seen, paste };
  }

  it.each([
    ["disabled", () => h.users.update("dev", { disabled: true })],
    ["deleted", () => h.users.delete("dev")],
    ["made an operator", () => h.users.update("dev", { role: "operator" })],
  ])("closes, and takes no more input, once its user is %s", async (_, change) => {
    const user = await h.auth.signIn("dev", PASSWORD);
    const { token } = await h.auth.createToken("laptop", { userId: user.id });
    const { seen, paste } = await view(token);
    expect(seen.viewer).toBe("dev (laptop)");
    await paste();
    expect(seen).toMatchObject({ handled: 1, closed: [] });
    await change();
    expect(seen).toMatchObject({ left: 1, closed: ["signed out"] });
    await paste();
    expect(seen.handled).toBe(1);
  });
});

describe("stored secrets in what an operator is sent", { timeout: 60_000 }, () => {
  const SECRET = 'made up "pw" 7Q&x';
  const at = "2026-11-22T10:00:00.000Z";
  let h: ApiHarness;
  afterEach(() => h.cleanup());

  async function setup(options: { secretKey?: string } = {}) {
    h = await apiHarness(options);
    await h.licensed();
    await h.users.create({ name: "olive", role: "operator", password: PASSWORD });
    await h.client.call("groups.create", { body: { name: "team" } });
    await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
    const path = join(h.dir, "auto.ts");
    await writeFile(path, "");
    h.runProcesses.infos.set(path, sampleInfo("upload-listing"));
    await h.client.call("automations.add", { body: { path } });
    const run = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    const process = h.runProcesses.runs.at(-1);
    process?.emit({ type: "end", ending: { status: "done", result: null, state: null } });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: run.id } })).status).toBe("done");
    return run.id;
  }

  const signInRequest = (cookie?: string) =>
    h.app.request("/api/session", {
      method: "POST",
      headers: { "content-type": "application/json", [WEB_REQUEST_HEADER]: "1", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ user: "olive", password: PASSWORD }),
    });
  const cookieOf = (res: Response) => res.headers.get("set-cookie")?.split(";")[0] ?? "";

  it("shows [secret] in a run, its log and an error", async () => {
    const id = await setup();
    // Stored before the secret was known, so nothing was masked on the way in.
    const record = await h.repos.runs.get(id);
    if (!record) throw new Error("no record");
    await h.repos.runs.put({ ...record, reason: `the page said ${SECRET}`, result: { note: SECRET } });
    const folder = runFolder(h.paths.runDir(id));
    await mkdir(folder.dir, { recursive: true });
    await folder.appendLog({ at, level: "error", step: null, item: null, message: `typed ${SECRET}` });
    await h.client.call("secrets.set", { body: { name: "pw", group: "team", value: SECRET } });
    const olive = h.as(cookieOf(await signInRequest()).split("=")[1] ?? "");

    for (const answer of [
      await olive.call("runs.get", { params: { id } }),
      await olive.call("runs.list", {}),
      await olive.call("runs.log", { params: { id } }),
    ]) {
      expect(JSON.stringify(answer)).not.toContain("made up");
      expect(JSON.stringify(answer)).toContain("[secret]");
    }
    await expect(olive.call("runs.get", { params: { id: SECRET } })).rejects.toMatchObject({ message: "no run [secret]" });
    // The developer's and admin's view is as before.
    expect((await h.client.call("runs.get", { params: { id } })).reason).toContain(SECRET);
  });

  it("gives an operator no answers while the values can't be read, but lets them sign in and out", async () => {
    const id = await setup({ secretKey: Buffer.alloc(32, 7).toString("base64") });
    const signedIn = cookieOf(await signInRequest());
    const olive = h.as(signedIn.split("=")[1] ?? "");
    // A value encrypted with some other key.
    await h.repos.secrets.insert({
      ...{ id: "s1", name: "pw", scope: "global", scopeId: "", sites: [], createdAt: at, updatedAt: at, lastUsedAt: null },
      ...{ nonce: "AAAA", ciphertext: "AAAA", tag: "AAAA", keyId: "another-key" },
    });
    for (const call of [() => olive.call("runs.get", { params: { id } }), () => olive.call("runs.log", { params: { id } })])
      await expect(call()).rejects.toMatchObject({ code: "internal", message: expect.stringMatching(/key/i) });

    const again = await signInRequest(signedIn);
    expect(again.status).toBe(200);
    const cookie = cookieOf(again);
    const session = await h.app.request("/api/session", { headers: { cookie } });
    expect(await session.json()).toEqual({ signedIn: true, name: "olive", role: "operator" });
    const out = await h.app.request("/api/session", { method: "DELETE", headers: { cookie, [WEB_REQUEST_HEADER]: "1" } });
    expect(out.status).toBe(200);
  });
});
