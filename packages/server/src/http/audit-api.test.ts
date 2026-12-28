/** The audit log over the API: every route that changes something is audited, and reading needs a team licence. */
import { writeFile } from "node:fs/promises";
import { type AddressInfo, connect } from "node:net";
import { join } from "node:path";
import { AUDIT_EXPORT_PATH, type AuditEntry, type Client, type RouteName, routes, WEB_REQUEST_HEADER } from "@baton/shared";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import type { WSEvents } from "hono/ws";
import { sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { type ApiHarness, apiHarness, sampleInfo, TEST_PASSWORD, testLicenceKeys } from "../testing/api-harness.ts";
import { addLiveRoute } from "./live-route.ts";
import type { PolicyRouteName } from "./policy.ts";
import { LOCAL_ENV } from "./web-auth.ts";

const READS = "not, because it only reads";
const KEEPS_ALIVE = "not, because it only keeps something alive";

/** Every route: the action its entry has, or why it has none. A new route fails the test until it's listed. */
const AUDITED: Record<PolicyRouteName, string> = {
  health: READS,
  status: READS,
  disk: READS,
  "session.create": "session.create",
  "session.get": "not, because it only says who is signed in (and renews that cookie)",
  "session.delete": "session.delete",
  "tokens.create": "token.create",
  "tokens.list": READS,
  "tokens.revoke": "token.revoke",
  "settings.get": READS,
  "settings.patch": "settings.change",
  "groups.list": READS,
  "groups.create": "group.create",
  "groups.get": READS,
  "groups.patch": "group.change",
  "groups.delete": "group.delete",
  "profiles.list": READS,
  "profiles.create": "profile.create",
  "profiles.get": READS,
  "profiles.patch": "profile.change",
  "profiles.delete": "profile.delete",
  "browser.open": "browser.open",
  "browser.touch": KEEPS_ALIVE,
  "browser.close": "browser.close",
  "browsers.list": READS,
  "events.list": READS,
  "automations.list": READS,
  "automations.add": "automation.add",
  "automations.get": READS,
  "automations.reload": "automation.reload",
  "automations.delete": "automation.delete",
  "runs.start": "run.start",
  "runs.manual": "run.start",
  "runs.list": READS,
  "runs.get": READS,
  "runs.patch": "run.change",
  "runs.stop": "run.stop",
  "runs.claim": "run.claim",
  "runs.touch": KEEPS_ALIVE,
  "runs.release": "run.release",
  "runs.resume": "run.resume",
  "runs.keep": "run.keep",
  "runs.park": "run.park",
  "runs.page": "run.page",
  "runs.secrets": READS,
  "runs.log": READS,
  "runs.link": "link.create",
  "links.list": READS,
  "links.revoke": "link.revoke",
  "link.open": "link.open",
  "link.use": "link.use",
  "stats.automations": READS,
  "hooks.list": READS,
  "hooks.add": "hook.add",
  "hooks.delete": "hook.delete",
  "channels.list": READS,
  "channels.add": "channel.add",
  "channels.change": "channel.change",
  "channels.remove": "channel.remove",
  "channels.test": "channel.test",
  "trash.list": READS,
  "trash.restore": "trash.restore",
  "trash.delete": "trash.delete",
  "trash.empty": "trash.delete",
  "secrets.list": READS,
  "secrets.set": "secret.set",
  "secrets.delete": "secret.delete",
  "users.list": READS,
  "users.create": "user.create",
  "users.update": "user.change",
  "users.delete": "user.delete",
  "me.get": READS,
  "me.password": "user.password",
  "licence.get": READS,
  "licence.set": "licence.set",
  "licence.delete": "licence.remove",
  "audit.list": READS,
  "audit.check": READS,
  "audit.export": "audit.export",
  "runs.file": "not, because it reads a run's own files",
  "live.connect": "live.watch",
  "live.download": "live.download",
};
const audited = Object.entries(AUDITED).filter(([, action]) => !action.startsWith("not, because"));

const PASSWORD = "a made up password";
const NEW_PASSWORD = "another made up password";
const STORED = "old oak Marten 7731";
const TYPED = "typed-into-the-page";

const keys = testLicenceKeys();
let h: ApiHarness;
let errors: string[];
beforeEach(async () => {
  errors = [];
  h = await apiHarness({
    licenceKeys: keys.publicKeys,
    pageTimeoutMs: 200,
    onError: (context, e) => errors.push(`${context}: ${(e as Error).message}`),
  });
});
afterEach(() => h.cleanup());

const rows = async (): Promise<AuditEntry[]> => (await h.audit.page({}, { limit: 100_000 })).reverse();
const data = (e: AuditEntry | undefined) => JSON.parse(e?.data ?? "null") as Record<string, unknown>;
const licence = () => h.client.call("licence.set", { body: { key: keys.licence() } });

async function addAutomation(client: Client = h.client): Promise<string> {
  const path = join(h.dir, "upload-listing.ts");
  await writeFile(path, "");
  h.runProcesses.infos.set(path, sampleInfo("upload-listing"));
  await client.call("automations.add", { body: { path } });
  return path;
}
async function setUp(): Promise<void> {
  await h.client.call("groups.create", { body: { name: "team" } });
  await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
}
const status = async (id: string) => (await h.client.call("runs.get", { params: { id } })).status;
/** A manual run waiting for someone, as its process would leave it. */
async function waitingRun(more: object = {}): Promise<string> {
  const before = h.runProcesses.runs.length;
  const run = await h.client.call("runs.manual", { body: { profile: "acct-a" } });
  await expect.poll(() => h.runProcesses.runs.length, { timeout: 30_000 }).toBeGreaterThan(before);
  const process = h.runProcesses.runs.at(-1);
  process?.emit({ type: "tab", targetId: `tab-${before}` });
  process?.emit({ type: "end", ending: { status: "needs_takeover", reason: "paused", error: null, state: null, ...more } });
  await expect.poll(() => status(run.id), { timeout: 30_000 }).toBe("needs_takeover");
  return run.id;
}
const claim = async (id: string) => (await h.client.call("runs.claim", { params: { id }, body: { as: "reader" } })).claimId;

/** A live view with the test playing the connection, and a finished download to fetch. */
async function liveView(token: string) {
  let events: WSEvents<WebSocket> = {};
  let viewer: { controls?: (has: boolean) => void } | undefined;
  const file = join(h.dir, "report.csv");
  // The name a browser gives a download can hold what the run typed.
  await writeFile(file, "a,b\n");
  const app = new Hono();
  addLiveRoute(app, {
    audit: h.audit,
    auth: h.auth,
    remoteApi: async () => false,
    hub: {
      join: async (_name: string, joining: typeof viewer) => {
        viewer = joining;
        return { handle: async () => {}, leave: () => {} };
      },
      download: async () => ({ state: "completed", path: file, filename: `${TYPED}.csv` }),
    } as never,
    upgradeWebSocket: ((create: (c: unknown) => WSEvents<WebSocket>) => (c: { text: (t: string) => Response }) => {
      events = create(c);
      return c.text("upgraded");
    }) as never,
  });
  const headers = { authorization: `Bearer ${token}` };
  const ws = { send: () => {}, close: () => {} } as never;
  return {
    async open() {
      await app.request("/api/live/acct-a", { headers }, LOCAL_ENV);
      events.onOpen?.(new Event("open"), ws);
      await expect.poll(() => viewer, { timeout: 30_000 }).toBeDefined();
    },
    control: (has: boolean) => viewer?.controls?.(has),
    close: () => events.onClose?.(new Event("close") as never, ws),
    download: () => app.request("/api/live/acct-a/downloads/1", { headers }, LOCAL_ENV),
  };
}

it("lists every route as audited, or says why not", () => {
  const all = [...(Object.keys(routes) as RouteName[]), "runs.file", "live.connect", "live.download", "audit.export"];
  expect(Object.keys(AUDITED).sort()).toEqual(all.sort());
  for (const [name, route] of Object.entries(routes)) if (route.method !== "GET") expect(AUDITED[name as RouteName], name).not.toBe(READS);
});

describe("every audited route", { timeout: 120_000 }, () => {
  it("leaves its entry", async () => {
    const done = new Set<string>();
    /** Does `what`, and expects it to have added an entry with the route's action. */
    async function does<T>(route: PolicyRouteName, what: () => Promise<T>): Promise<T> {
      const before = (await rows()).at(-1)?.id ?? 0;
      const result = await what();
      const added = (await rows()).filter((r) => r.id > before).map((r) => r.action);
      expect(added, route).toContain(AUDITED[route]);
      done.add(route);
      return result;
    }
    const c = h.client;

    await does("licence.set", licence);
    await does("settings.patch", () => c.call("settings.patch", { body: { set: { claimIdleMin: 20 } } }));
    await does("groups.create", () => c.call("groups.create", { body: { name: "team" } }));
    await does("groups.patch", () => c.call("groups.patch", { params: { name: "team" }, body: { set: { idleCloseMin: 5 } } }));
    await does("profiles.create", () => c.call("profiles.create", { body: { name: "acct-a", group: "team" } }));
    await does("profiles.patch", () => c.call("profiles.patch", { params: { name: "acct-a" }, body: { set: { defaultPriority: 1 } } }));
    await does("secrets.set", () => c.call("secrets.set", { body: { name: "pw", value: STORED } }));

    await does("users.create", () => c.call("users.create", { body: { name: "olive", role: "developer", password: PASSWORD } }));
    await does("users.update", () => c.call("users.update", { params: { name: "olive" }, body: { role: "admin" } }));
    let cookie = "";
    await does("session.create", async () => {
      const res = await h.app.request("/api/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user: "olive", password: PASSWORD }),
      });
      cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
    });
    const olive = h.as(cookie.split("=")[1] ?? "");
    await does("me.password", () => olive.call("me.password", { body: { old: PASSWORD, password: NEW_PASSWORD } }));
    await does("session.delete", async () =>
      h.app.request("/api/session", { method: "DELETE", headers: { cookie, [WEB_REQUEST_HEADER]: "1" } }),
    );
    const made = await does("tokens.create", () => c.call("tokens.create", { body: { name: "laptop" } }));
    await does("tokens.revoke", () => c.call("tokens.revoke", { params: { id: made.id } }));
    await does("users.delete", () => c.call("users.delete", { params: { name: "olive" } }));

    const hook = await does("hooks.add", () =>
      c.call("hooks.add", { body: { on: ["run.done"], webhook: "https://app.example.com/hook?key=abc123" } }),
    );
    await does("hooks.delete", () => c.call("hooks.delete", { params: { id: hook.id } }));

    const webhook = "https://hooks.slack.com/services/T000/B000/abcdefghijklmnopqrstuvwx";
    await does("channels.add", () => c.call("channels.add", { body: { name: "alerts", kind: "slack", webhook } }));
    await does("channels.change", () => c.call("channels.change", { params: { name: "alerts" }, body: { events: ["done"] } }));
    await does("channels.test", () => c.call("channels.test", { params: { name: "alerts" } }));
    await does("channels.remove", () => c.call("channels.remove", { params: { name: "alerts" } }));
    expect(JSON.stringify(await rows())).not.toContain("abcdefghijklmnopqrstuvwx");

    await does("automations.add", () => addAutomation());
    await does("automations.reload", () => c.call("automations.reload", { params: { name: "upload-listing" } }));

    await does("browser.open", () => c.call("browser.open", { params: { name: "acct-a" }, body: {} }));
    await does("browser.close", () => c.call("browser.close", { params: { name: "acct-a" }, query: {} }));

    const started = await does("runs.start", () =>
      c.call("runs.start", {
        body: { automation: "upload-listing", profile: "acct-a", input: { secretish: TYPED }, notBefore: "2030-01-01T00:00:00.000Z" },
      }),
    );
    await does("runs.patch", () => c.call("runs.patch", { params: { id: started.id }, body: { priority: 3 } }));
    await does("runs.stop", () => c.call("runs.stop", { params: { id: started.id } }));

    let id = "";
    await does("runs.manual", async () => {
      id = await waitingRun({ resumesWhenSolved: true });
    });
    const link = await does("runs.link", () => c.call("runs.link", { params: { id } }));
    const secret = link.url.split("#")[1] ?? "";
    const post = async (path: string, body: object) =>
      h.app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json", [WEB_REQUEST_HEADER]: "1" },
        body: JSON.stringify(body),
      });
    await does("link.open", () => post("/api/link/open", { secret }));
    let linkCookie = "";
    await does("link.use", async () => {
      const res = await post("/api/link/use", { secret, password: TEST_PASSWORD });
      linkCookie = res.headers.get("set-cookie")?.split(";")[0]?.split("=")[1] ?? "";
    });
    await does("links.revoke", () => c.call("links.revoke", { params: { id: link.id } }));
    expect(JSON.stringify(await rows())).not.toContain(secret);
    expect(JSON.stringify(await rows())).not.toContain(linkCookie);
    let held = await does("runs.claim", () => claim(id));
    await does("runs.keep", () => c.call("runs.keep", { params: { id }, body: { claim: held } }));
    // The page process is a pretend one and never answers: what was asked for is recorded all the same.
    await does("runs.page", () =>
      c
        .call("runs.page", {
          params: { id },
          body: { claim: held, command: { kind: "fill", target: { label: "Note" }, value: TYPED } },
        })
        .catch(() => {}),
    );
    await does("runs.release", () => c.call("runs.release", { params: { id }, body: { claim: held } }));
    await does("runs.park", () => c.call("runs.park", { params: { id }, body: { reason: `later, ${TYPED}` } }));
    await does("runs.resume", () => c.call("runs.resume", { params: { id }, body: {} }));
    await c.call("runs.stop", { params: { id } });
    held = "";

    await does("secrets.delete", () => c.call("secrets.delete", { params: { name: "pw" }, query: {} }));
    await does("automations.delete", () => c.call("automations.delete", { params: { name: "upload-listing" } }));

    const view = await liveView(h.token);
    await does("live.connect", () => view.open());
    view.control(true);
    view.control(false);
    view.control(true);
    view.close();
    await expect.poll(async () => (await rows()).at(-1)?.action, { timeout: 30_000 }).toBe("live.leave");
    expect((await rows()).map((r) => r.action).filter((a) => a.startsWith("live."))).toEqual([
      "live.watch",
      "live.control",
      "live.control_end",
      "live.control",
      "live.control_end",
      "live.leave",
    ]);
    await does("live.download", async () => expect((await view.download()).status).toBe(200));
    expect(data((await rows()).at(-1))).toEqual({ download: "1" });

    // The runs' browser is still open.
    await c.call("browser.close", { params: { name: "acct-a" }, query: { force: true } });
    const trashed = await does("profiles.delete", () => c.call("profiles.delete", { params: { name: "acct-a" } }));
    await does("trash.restore", () => c.call("trash.restore", { params: { id: trashed.id } }));
    const again = await c.call("profiles.delete", { params: { name: "acct-a" } });
    await does("trash.delete", () => c.call("trash.delete", { params: { id: again.id } }));
    await c.call("profiles.create", { body: { name: "acct-b", group: "team" } });
    await c.call("profiles.delete", { params: { name: "acct-b" } });
    await does("trash.empty", () => c.call("trash.empty"));
    await does("groups.delete", () => c.call("groups.delete", { params: { name: "team" } }));

    await does("audit.export", async () => (await h.fetch(`http://baton${AUDIT_EXPORT_PATH}`, auth())).text());
    await does("licence.delete", () => c.call("licence.delete"));
    expect([...done].sort()).toEqual(audited.map(([name]) => name).sort());

    const all = await rows();
    const text = JSON.stringify(all);
    for (const value of [TEST_PASSWORD, PASSWORD, NEW_PASSWORD, STORED, TYPED, "abc123", h.token, made.token, keys.licence()])
      expect(text).not.toContain(value);
    expect(text).not.toContain(cookie.split("=")[1]);
    expect(data(all.find((r) => r.action === "settings.change"))).toEqual({ changes: { claimIdleMin: [null, 20] } });
    expect(data(all.find((r) => r.action === "run.page"))).toEqual({ kind: "fill", target: { label: "Note" } });
    expect(all.find((r) => r.action === "run.page")).toMatchObject({ target: id, via: "token:test", user: null });
    expect(all.find((r) => r.action === "session.create")).toMatchObject({ user: "olive", via: "web", address: "127.0.0.1" });
    expect((await h.audit.check()).ok).toBe(true);
    expect(errors.filter((e) => e.includes("audit"))).toEqual([]);
  });

  it("records wrong sign-ins, without a name that is nobody's", async () => {
    for (const user of ["admin", "a password typed as the name"]) {
      await h.anon.call("session.create", { body: { user, password: "not the password" } }).catch(() => {});
    }
    const failed = (await rows()).filter((r) => r.action === "signin.failed");
    expect(failed.map((r) => [r.target, data(r)])).toEqual([
      ["admin", { why: "wrong password" }],
      [null, { why: "wrong password", unknownUser: true }],
    ]);
    expect(JSON.stringify(await rows())).not.toContain("typed as the name");
  });

  it("masks stored values in names and settings", async () => {
    await h.client.call("secrets.set", { body: { name: "pw", value: STORED } });
    await h.client.call("tokens.create", { body: { name: `token ${STORED}` } });
    await h.client.call("settings.patch", { body: { set: { browserExecutable: `/opt/${STORED}/chrome` } } });
    expect(JSON.stringify(await rows())).not.toContain(STORED);
  });

  it("masks stored values before a page command is shortened", async () => {
    const reserved = "made?up#value 9";
    await setUp();
    await h.client.call("secrets.set", { body: { name: "pw", value: STORED } });
    await h.client.call("secrets.set", { body: { name: "reserved", value: reserved } });
    const id = await waitingRun();
    const claimId = await claim(id);
    for (const command of [
      // The value crosses the place where a long name is cut.
      { kind: "click", target: { text: `${"x".repeat(72)}${STORED}` } },
      // The value has what an address is cut at, and what an address writes differently.
      { kind: "goto", url: `https://app.example.com/a/${reserved}` },
      { kind: "goto", url: `https://app.example.com/b/${STORED}` },
    ] as const) {
      // Nothing answers on the page here; the command is recorded before it's tried.
      await h.client.call("runs.page", { params: { id }, body: { claim: claimId, command } }).catch(() => {});
    }
    const recorded = (await rows()).filter((r) => r.action === "run.page");
    expect(recorded.map(data)).toEqual([
      { kind: "click", target: { text: `${"x".repeat(72)}[secret]` } },
      { kind: "goto", url: "https://app.example.com/a/[secret]" },
      { kind: "goto", url: "https://app.example.com/b/[secret]" },
    ]);
  });

  it("makes no change it can't record, but still stops a run and signs out", async () => {
    await setUp();
    await addAutomation();
    const { id } = await h.client.call("runs.start", {
      body: { automation: "upload-listing", profile: "acct-a", input: {}, notBefore: "2030-01-01T00:00:00.000Z" },
    });
    const res = await h.app.request("/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: TEST_PASSWORD }),
    });
    const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
    await sql`create trigger no_audit before insert on audit begin select raise(abort, 'the disk is full'); end`.execute(h.db);

    await expect(h.client.call("groups.create", { body: { name: "other" } })).rejects.toThrow();
    await expect(h.client.call("secrets.set", { body: { name: "pw", value: STORED } })).rejects.toThrow();
    await expect(h.client.call("runs.patch", { params: { id }, body: { priority: 3 } })).rejects.toThrow();
    expect((await h.client.call("groups.list")).map((g) => g.name)).toEqual(["team"]);
    expect(await h.client.call("secrets.list", {})).toEqual([]);
    expect((await h.client.call("runs.stop", { params: { id } })).status).toBe("stopped");
    const out = await h.app.request("/api/session", { method: "DELETE", headers: { cookie, [WEB_REQUEST_HEADER]: "1" } });
    expect(out.status).toBe(200);
    expect(await (await h.app.request("/api/session", { headers: { cookie } })).json()).toMatchObject({ signedIn: false });
  });
});

const auth = () => ({ headers: { authorization: `Bearer ${h.token}` } });
const exported = async (query: string) => h.fetch(`http://baton${AUDIT_EXPORT_PATH}${query}`, auth());

describe("reading the log", { timeout: 60_000 }, () => {
  it("needs a team licence, in its grace days too; writing never does", async () => {
    await setUp();
    expect((await rows()).map((r) => r.action)).toContain("group.create");
    const refused = async () => {
      await expect(h.client.call("audit.list", {})).rejects.toMatchObject({ code: "forbidden" });
      await expect(h.client.call("audit.check")).rejects.toMatchObject({ code: "forbidden" });
      expect((await exported("")).status).toBe(403);
    };
    await refused();
    await licence();
    expect((await h.client.call("audit.check")).ok).toBe(true);
    h.advance(Date.parse("2027-11-02T00:00:00.000Z") - Date.parse("2026-11-22T10:00:00.000Z"));
    expect((await h.client.call("audit.check")).ok).toBe(true);
    h.advance(400 * 24 * 60 * 60 * 1000);
    await refused();
    await h.client.call("groups.create", { body: { name: "later" } });
    expect((await rows()).at(-1)).toMatchObject({ action: "group.create", target: "later" });
  });

  it("filters and pages, newest first", async () => {
    await licence();
    for (let i = 0; i < 5; i++) {
      h.advance(60_000);
      await h.client.call("groups.create", { body: { name: `team-${i}` } });
    }
    const filter = { action: "group.create" };
    const first = await h.client.call("audit.list", { query: { ...filter, limit: 2 } });
    expect(first.entries.map((e) => e.target)).toEqual(["team-4", "team-3"]);
    const second = await h.client.call("audit.list", { query: { ...filter, limit: 2, before: first.next ?? 0 } });
    expect(second.entries.map((e) => e.target)).toEqual(["team-2", "team-1"]);
    const one = await h.client.call("audit.list", { query: { target: "team-2" } });
    expect(one).toMatchObject({ entries: [{ target: "team-2", via: "token:test" }], next: null });
    const between = await h.client.call("audit.list", {
      query: { from: "2026-11-22T10:02:00Z", to: "2026-11-22T11:04:00+01:00" },
    });
    expect(between.entries.map((e) => e.target)).toEqual(["team-2", "team-1"]);
    expect((await h.client.call("audit.list", { query: { user: "nobody" } })).entries).toEqual([]);
  });

  it("exports JSON lines that carry what was hashed", async () => {
    await licence();
    await setUp();
    const res = await exported("?format=jsonl");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="baton-audit.jsonl"');
    const lines = (await res.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as AuditEntry);
    expect(lines).toEqual(await rows());
    expect(lines.at(-1)?.action).toBe("audit.export");
    expect((await exported("?format=xml")).status).toBe(400);
  });

  it.each(["1.1", "1.0"])("breaks the download off when entries it should hold are cut meanwhile (HTTP/%s)", async (version) => {
    await licence();
    await h.audit.record(...Array.from({ length: 30_000 }, () => ({ action: "a", data: { note: "x".repeat(150) } })));
    h.advance(40 * 24 * 60 * 60 * 1000);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    // A real connection: in-process requests don't show how one ends.
    const server = serve({ fetch: (req, env) => h.app.fetch(req, { ...env, ...LOCAL_ENV }), hostname: "127.0.0.1", port: 0 });
    try {
      await new Promise((resolve) => server.once("listening", resolve));
      const { port } = server.address() as AddressInfo;
      // A raw request, to choose the HTTP version and see how the connection ends.
      const socket = connect(port, "127.0.0.1");
      let got = "";
      const ended = new Promise<string>((resolve) => {
        socket.once("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
        socket.once("end", () => resolve("end"));
      });
      socket.on("data", (chunk) => {
        got += chunk.toString("latin1");
      });
      socket.write(`GET ${AUDIT_EXPORT_PATH} HTTP/${version}\r\nHost: baton\r\nAuthorization: Bearer ${h.token}\r\n`);
      socket.write("Connection: close\r\n\r\n");
      await new Promise((resolve) => socket.once("data", resolve));
      // Nothing more is read for now, so the server can't have got far.
      socket.pause();
      await h.audit.cut(30);
      socket.resume();
      const how = await ended;
      expect(got).toContain("200 OK");
      // HTTP/1.1 ends a whole answer with an empty chunk; in HTTP/1.0 the close is the end, so it mustn't be a normal one.
      if (version === "1.1") expect(got.endsWith("0\r\n\r\n")).toBe(false);
      else expect(how).toBe("ECONNRESET");
      expect(logged.mock.calls.join()).toContain("older entries were removed");
      // The server is still there.
      expect((await fetch(`http://127.0.0.1:${port}${AUDIT_EXPORT_PATH}`, auth())).status).toBe(200);
    } finally {
      server.close();
      logged.mockRestore();
    }
  });

  it("exports CSV in which no name a user can choose runs as a formula", async () => {
    await licence();
    const names = ['=HYPERLINK("https://app.example.com")', "+1+1", "-2+3", "@SUM(A1)", "\t=1", "\r\n=1", "\n=1", "＝1", 'a","=1'];
    for (const name of names) await h.client.call("tokens.create", { body: { name } });
    const text = await (await exported("?format=csv&action=token.create")).text();
    expect(text.startsWith("id,at,user,via,address,action,target,data,prevHash,hash\r\n")).toBe(true);
    // Every cell is quoted, with quotes doubled: split it the way a spreadsheet does.
    const cells = [...text.slice(text.indexOf("\r\n") + 2).matchAll(/"((?:[^"]|"")*)"/g)].map((m) => (m[1] ?? "").replaceAll('""', '"'));
    expect(cells.length % 10).toBe(0);
    for (const cell of cells) expect(cell).not.toMatch(/^[=+\-@\t\r\n＝＋－＠]/);
    for (const name of names) expect(cells).toContain(/^[=+\-@\t\r\n＝]/.test(name) ? `'${name}` : name);
  });

  it("is for admins only", async () => {
    await licence();
    const agent = await h.client.call("tokens.create", { body: { name: "bot", scope: "agent" } });
    await h.client.call("users.create", { body: { name: "dev", role: "developer", password: PASSWORD } });
    const dev = await h.anon.call("tokens.create", { body: { name: "d", user: "dev", password: PASSWORD } });
    for (const token of [agent.token, dev.token]) {
      await expect(h.as(token).call("audit.list", {})).rejects.toMatchObject({ code: "forbidden" });
      await expect(h.as(token).call("audit.check")).rejects.toMatchObject({ code: "forbidden" });
      const res = await h.fetch(`http://baton${AUDIT_EXPORT_PATH}`, { headers: { authorization: `Bearer ${token}` } });
      expect(res.status).toBe(403);
    }
  });

  it("keeps entries for auditDays, never less than 30", async () => {
    await licence();
    await expect(h.client.call("settings.patch", { body: { set: { auditDays: 29 } } })).rejects.toThrow();
    expect((await h.client.call("settings.get")).effective.auditDays).toBe(365);
  });
});
