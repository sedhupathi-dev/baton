/** Takeover links over the API: making and using one, what its session may do, and when it ends. */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LINK_REQUEST_HEADER, type RouteName, routes, WEB_REQUEST_HEADER } from "@baton/shared";
import { Hono } from "hono";
import type { WSEvents } from "hono/ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { LINK_SESSION_MS } from "../links/service.ts";
import { type ApiHarness, apiHarness, TEST_PASSWORD, testLicenceKeys } from "../testing/api-harness.ts";
import { requestFor } from "../testing/route-requests.ts";
import { addLiveRoute } from "./live-route.ts";
import type { PolicyRouteName } from "./policy.ts";

const PASSWORD = "a made up password";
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
  await h.client.call("licence.set", { body: { key: keys.licence() } });
  await h.client.call("groups.create", { body: { name: "team" } });
  await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
});
afterEach(() => h.cleanup());

const user = (name: string, role: "admin" | "developer" | "operator") =>
  h.client.call("users.create", { body: { name, role, password: PASSWORD } });
const status = async (id: string) => (await h.client.call("runs.get", { params: { id } })).status;

/** A manual run waiting for someone, as its process would leave it. */
async function waitingRun(): Promise<string> {
  const before = h.runProcesses.runs.length;
  const run = await h.client.call("runs.manual", { body: { profile: "acct-a" } });
  await expect.poll(() => h.runProcesses.runs.length, { timeout: 30_000 }).toBeGreaterThan(before);
  const process = h.runProcesses.runs.at(-1);
  process?.emit({ type: "tab", targetId: `tab-${before}` });
  process?.emit({ type: "end", ending: { status: "needs_takeover", reason: "a login page", error: null, state: null } });
  await expect.poll(() => status(run.id), { timeout: 30_000 }).toBe("needs_takeover");
  return run.id;
}

type Sent = { body?: unknown; link?: string; cookie?: string; web?: boolean; headers?: Record<string, string> };
/** A browser's request over the network: with a link's session (`link`), a sign-in (`cookie`), both or neither. */
async function send(method: string, path: string, { body, link, cookie, web = true, headers = {} }: Sent = {}) {
  const cookies = [link && `baton_link=${link}`, cookie && `baton_session=${cookie}`].filter(Boolean).join("; ");
  return h.app.request(path, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(cookies ? { cookie: cookies } : {}),
      ...(link === undefined ? {} : { [LINK_REQUEST_HEADER]: "1" }),
      ...(web ? { [WEB_REQUEST_HEADER]: "1" } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const cookieOf = (res: Response, name: string) => res.headers.get("set-cookie")?.match(new RegExp(`${name}=([^;]*)`))?.[1] ?? "";
const signedIn = async (name: string) =>
  cookieOf(await send("POST", "/api/session", { body: { user: name, password: PASSWORD } }), "baton_session");
const secretOf = (url: string) => url.split("#")[1] ?? "";
const makeLink = async (run: string) => h.client.call("runs.link", { params: { id: run } });
const use = (secret: string, more: object = {}, sent: Sent = {}) => send("POST", "/api/link/use", { ...sent, body: { secret, ...more } });
const anonymousOn = async () => h.client.call("settings.patch", { body: { set: { linksWithoutSignIn: true } } });
/** A used link's session, without a sign-in or as this user. */
async function sessionFor(run: string, name?: string) {
  const link = await makeLink(run);
  if (name === undefined) await anonymousOn();
  const res = await use(secretOf(link.url), name === undefined ? {} : { user: name, password: PASSWORD });
  expect(res.status, await res.clone().text()).toBe(200);
  return { ...link, session: cookieOf(res, "baton_link") };
}
const claim = async (run: string, session: string) => {
  const res = await send("POST", `/api/runs/${run}/claim`, { link: session, body: { as: "me" } });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { claimId: string }).claimId;
};
const sees = async (run: string, session: string) => (await send("GET", `/api/runs/${run}`, { link: session })).status;
const answer = async (res: Response) => [res.status, ((await res.json()) as { message?: string }).message];

describe("making a link", { timeout: 120_000 }, () => {
  it("is for whoever may take the run over, never an agent token, and only with a licence", async () => {
    const run = await waitingRun();
    await user("dana", "developer");
    await user("olive", "operator");
    for (const name of ["dana", "olive"]) {
      const res = await send("POST", `/api/runs/${run}/links`, { cookie: await signedIn(name) });
      expect(res.status, name).toBe(200);
    }
    const bot = await h.client.call("tokens.create", { body: { name: "bot", scope: "agent" } });
    await expect(h.as(bot.token).call("runs.link", { params: { id: run } })).rejects.toThrow("not allowed for agent tokens");
    await h.client.call("licence.delete");
    await expect(makeLink(run)).rejects.toThrow("need a team licence");
  });

  it("is only for a run that waits, and its address is the server's own, whatever Host says", async () => {
    const run = await waitingRun();
    await user("olive", "operator");
    const res = await send("POST", `/api/runs/${run}/links`, {
      cookie: await signedIn("olive"),
      headers: { host: "10.9.8.7:9999", "x-forwarded-host": "evil.example.net" },
    });
    const { url, expiresAt } = (await res.json()) as { url: string; expiresAt: string };
    expect(url).toMatch(/^https:\/\/baton\.example\.com\/link#[\w-]{43}$/);
    expect(Date.parse(expiresAt) - Date.parse("2026-11-22T10:00:00.000Z")).toBe(60 * 60_000);
    await h.client.call("runs.stop", { params: { id: run } });
    await expect(makeLink(run)).rejects.toThrow("waiting for a takeover");
  });
});

describe("opening and using a link", { timeout: 120_000 }, () => {
  it("shows the run without using anything up, however often", async () => {
    const run = await waitingRun();
    const secret = secretOf((await makeLink(run)).url);
    for (let i = 0; i < 3; i++) {
      const res = await send("POST", "/api/link/open", { body: { secret } });
      expect(await res.json()).toEqual({
        automation: "manual",
        profile: "acct-a",
        reason: "a login page",
        needsSignIn: true,
        signedInAs: null,
        controlled: false,
        session: null,
      });
    }
    for (const method of ["GET", "HEAD"]) expect((await send(method, "/api/link/use")).status).toBe(404);
    expect((await use(secret, { password: TEST_PASSWORD })).status).toBe(200);
  });

  it("is used up exactly once, also by two at the same moment", async () => {
    const run = await waitingRun();
    await anonymousOn();
    const secret = secretOf((await makeLink(run)).url);
    const both = await Promise.all([use(secret), use(secret)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 404]);
    expect((await h.audit.page({ action: "link.use" }, { limit: 10 })).length).toBe(1);
  });

  it("gives one and the same answer for a wrong, used, ended or revoked link", async () => {
    const run = await waitingRun();
    await anonymousOn();
    const used = secretOf((await makeLink(run)).url);
    await use(used);
    const revoked = await makeLink(run);
    await h.client.call("links.revoke", { params: { id: revoked.id } });
    const late = secretOf((await makeLink(run)).url);
    h.advance(60 * 60_000);
    const other = await waitingRunOnSecondProfile();
    const over = secretOf((await makeLink(other)).url);
    await h.client.call("runs.stop", { params: { id: other } });
    const answers = [];
    // Each from its own address: the limits on wrong links are tried below.
    for (const [i, secret] of ["no such link", used, secretOf(revoked.url), late, over].entries()) {
      const res = await h.app.request("/api/link/open", {
        method: "POST",
        headers: { "content-type": "application/json", [WEB_REQUEST_HEADER]: "1", "x-test-ip": `192.168.1.${i + 2}` },
        body: JSON.stringify({ secret }),
      });
      answers.push(await answer(res));
    }
    expect(new Set(answers.map(String)).size).toBe(1);
    expect(answers[0]?.[0]).toBe(404);
  });

  it("limits wrong tries, without touching the limits on passwords", async () => {
    const statuses = [];
    for (let i = 0; i < 7; i++) statuses.push((await send("POST", "/api/link/open", { body: { secret: `wrong-${i}` } })).status);
    expect(statuses).toEqual([404, 404, 404, 404, 404, 429, 429]);
    expect((await send("POST", "/api/session", { body: { password: TEST_PASSWORD } })).status).toBe(200);
  });

  it("asks for a sign-in while linksWithoutSignIn is off, limits wrong passwords, and leaves the sign-in there is alone", async () => {
    const run = await waitingRun();
    await user("olive", "operator");
    const secret = secretOf((await makeLink(run)).url);
    expect(await (await use(secret)).json()).toMatchObject({ error: "unauthorized", details: { needsSignIn: true } });
    const wrong = await use(secret, { user: "olive", password: "not the password" });
    expect(wrong.status).toBe(401);
    expect((await h.audit.page({ action: "signin.failed" }, { limit: 10 })).length).toBe(1);
    const cookie = await signedIn("olive");
    expect((await use(secret, {}, { cookie, web: false })).status).toBe(403);
    const res = await use(secret, {}, { cookie });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toMatch(/^baton_link=[\w-]{43}; .*HttpOnly.*SameSite=Strict/);
    expect((await send("GET", "/api/runs", { cookie })).status).toBe(200);
  });
});

async function waitingRunOnSecondProfile(): Promise<string> {
  await h.client.call("profiles.create", { body: { name: "acct-b", group: "team" } });
  const before = h.runProcesses.runs.length;
  const run = await h.client.call("runs.manual", { body: { profile: "acct-b" } });
  await expect.poll(() => h.runProcesses.runs.length, { timeout: 30_000 }).toBeGreaterThan(before);
  const process = h.runProcesses.runs.at(-1);
  process?.emit({ type: "tab", targetId: `tab-${before}` });
  process?.emit({ type: "end", ending: { status: "needs_takeover", reason: "paused", error: null, state: null } });
  await expect.poll(() => status(run.id), { timeout: 30_000 }).toBe("needs_takeover");
  return run.id;
}

/** Without a sign-in, and with one: what each kind of session may call. Written out; a new route must be added here. */
const MAY: Record<PolicyRouteName, [anonymous: boolean, signedIn: boolean]> = {
  health: [false, false],
  status: [false, false],
  disk: [false, false],
  "session.create": [false, false],
  "session.get": [true, true],
  "session.delete": [true, true],
  "tokens.create": [false, false],
  "tokens.list": [false, false],
  "tokens.revoke": [false, false],
  "settings.get": [false, false],
  "settings.patch": [false, false],
  "groups.list": [false, false],
  "groups.create": [false, false],
  "groups.get": [false, false],
  "groups.patch": [false, false],
  "groups.delete": [false, false],
  "profiles.list": [false, false],
  "profiles.create": [false, false],
  "profiles.get": [false, false],
  "profiles.patch": [false, false],
  "profiles.delete": [false, false],
  "browser.open": [false, false],
  "browser.touch": [false, false],
  "browser.close": [false, false],
  "browsers.list": [false, false],
  "events.list": [false, false],
  "automations.list": [false, false],
  "automations.add": [false, false],
  "automations.get": [false, true],
  "automations.reload": [false, false],
  "automations.delete": [false, false],
  "runs.start": [false, false],
  "runs.manual": [false, false],
  "runs.list": [false, false],
  "runs.get": [true, true],
  "runs.patch": [false, false],
  "runs.stop": [false, true],
  "runs.claim": [true, true],
  "runs.touch": [true, true],
  "runs.release": [true, true],
  "runs.resume": [true, true],
  "runs.keep": [false, true],
  "runs.park": [true, true],
  "runs.page": [true, true],
  "runs.secrets": [false, true],
  "runs.log": [false, true],
  "runs.link": [false, false],
  "links.list": [false, false],
  "links.revoke": [false, false],
  "link.open": [false, false],
  "link.use": [false, false],
  "stats.automations": [false, false],
  "channels.list": [false, false],
  "channels.add": [false, false],
  "channels.change": [false, false],
  "channels.remove": [false, false],
  "channels.test": [false, false],
  "hooks.list": [false, false],
  "hooks.add": [false, false],
  "hooks.delete": [false, false],
  "trash.list": [false, false],
  "trash.restore": [false, false],
  "trash.delete": [false, false],
  "trash.empty": [false, false],
  "secrets.list": [false, false],
  "secrets.set": [false, false],
  "secrets.delete": [false, false],
  "users.list": [false, false],
  "users.create": [false, false],
  "users.update": [false, false],
  "users.delete": [false, false],
  "me.get": [false, false],
  "me.password": [false, false],
  "licence.get": [false, false],
  "licence.set": [false, false],
  "licence.delete": [false, false],
  "audit.list": [false, false],
  "audit.check": [false, false],
  "audit.export": [false, false],
  "runs.file": [true, true],
  "live.connect": [true, true],
  "live.download": [true, true],
};

/** The live view with the test playing the connection. */
function liveRoute() {
  let events: WSEvents<WebSocket> = {};
  const seen: { entry?: unknown; name?: string; closed?: string } = {};
  const app = new Hono();
  addLiveRoute(app, {
    audit: h.audit,
    auth: h.auth,
    links: h.links,
    remoteApi: async () => false,
    hub: {
      join: async (_name: string, viewer: { entry: unknown; name: string }) => {
        Object.assign(seen, { entry: viewer.entry, name: viewer.name });
        return { handle: async () => {}, leave: () => {} };
      },
      download: async () => null,
    } as never,
    upgradeWebSocket: ((create: (c: unknown) => WSEvents<WebSocket>) => (c: { text: (t: string) => Response }) => {
      events = create(c);
      return c.text("upgraded");
    }) as never,
  });
  app.onError((e, c) => c.json({ message: e.message }, (e as { status?: 403 }).status ?? 500));
  const headers = (session: string) => ({ cookie: `baton_link=${session}` });
  return {
    seen,
    get: (path: string, session: string) => app.request(path, { headers: headers(session) }),
    async open(session: string, profile = "acct-a") {
      const res = await app.request(`/api/live/${profile}?link=1`, { headers: headers(session) });
      expect(res.status).toBe(200);
      const ws = { send: () => {}, close: (_code: number, reason: string) => Object.assign(seen, { closed: reason }) } as never;
      events.onOpen?.(new Event("open"), ws);
      await expect.poll(() => seen.entry, { timeout: 30_000 }).toBeDefined();
    },
    close: () => events.onClose?.(new Event("close") as never, {} as never),
  };
}

describe("what a link's session may do", { timeout: 120_000 }, () => {
  it("lists every route", () => {
    const all = [...(Object.keys(routes) as RouteName[]), "runs.file", "live.connect", "live.download", "audit.export"];
    expect(Object.keys(MAY).sort()).toEqual(all.sort());
  });

  for (const [kind, column, name] of [
    ["without a sign-in", 0, undefined],
    ["with a sign-in", 1, "olive"],
  ] as const) {
    it(`is every route tried, ${kind}`, async () => {
      await h.client.call("automations.add", { body: { path: await automationFile() } });
      await user("olive", "operator");
      const run = await waitingRun();
      const { session } = await sessionFor(run, name);
      const spare = (await sessionFor(run, name)).session;
      const live = liveRoute();
      // What would end the session or the run is tried last.
      const last = ["runs.resume", "runs.park", "session.delete", "runs.stop"];
      const names = (Object.keys(MAY) as PolicyRouteName[]).sort((a, b) => last.indexOf(a) - last.indexOf(b));
      for (const route of names) {
        const req = requestFor(route);
        // Signing out is tried with a second session, as the run has ended the first by then.
        const using = route === "session.delete" && MAY[route][column] ? spare : session;
        const path = req.path
          .replace("/runs/nonexistent", `/runs/${run}`)
          .replace("/automations/nonexistent", "/automations/manual")
          .replace("shot.png", "agent-1.png");
        // Once resumed the run goes on: nothing to take then, and the policy's answer is all that's asked.
        const takes =
          MAY[route][column] && path.includes(`/runs/${run}/`) && route !== "runs.claim" && (await status(run)) === "needs_takeover";
        const claimId = takes ? await claim(run, session) : "cl_x";
        const body = req.body && typeof req.body === "object" && "claim" in req.body ? { ...req.body, claim: claimId } : req.body;
        const withClaim = route === "runs.resume" || route === "runs.park" ? { claim: claimId } : body;
        const res = route.startsWith("live.")
          ? await live.get(`${path}?link=1`, using)
          : await send(req.method, `${path}${route === "runs.file" ? `?claim=${claimId}` : ""}`, {
              link: using,
              ...(withClaim === undefined ? {} : { body: withClaim }),
            });
        if (MAY[route][column]) expect([401, 403], `${route}: ${await res.clone().text()}`).not.toContain(res.status);
        else expect(res.status, `${route}: ${await res.clone().text()}`).toBe(403);
        // Free for the next route: the one claim there may be, whoever just made it.
        const made = route === "runs.claim" && res.status === 200 ? ((await res.json()) as { claimId: string }).claimId : claimId;
        if (made !== "cl_x" && !last.includes(route))
          await send("POST", `/api/runs/${run}/release`, { link: session, body: { claim: made } });
      }
    });

    it(`reaches no other run or profile, ${kind}`, async () => {
      await user("olive", "operator");
      const run = await waitingRun();
      const other = await waitingRunOnSecondProfile();
      const { session } = await sessionFor(run, name);
      for (const route of Object.keys(MAY) as PolicyRouteName[]) {
        if (!MAY[route][column] || !requestFor(route).path.includes("/runs/nonexistent")) continue;
        const req = requestFor(route);
        const res = await send(req.method, req.path.replace("nonexistent", other), {
          link: session,
          ...(req.body === undefined ? {} : { body: req.body }),
        });
        expect(res.status, route).toBe(403);
      }
      const live = liveRoute();
      expect((await live.get("/api/live/acct-b?link=1", session)).status).toBe(403);
      expect((await live.get("/api/live/acct-b/downloads/1?link=1", session)).status).toBe(403);
      expect((await live.get("/api/live/acct-a?link=1&hold=x", session)).status).toBe(403);
    });
  }

  for (const name of [undefined, "olive"]) {
    it(`sees nothing of the profile's proxy, ${name ? "with" : "without"} a sign-in`, async () => {
      await h.client.call("automations.add", { body: { path: await automationFile() } });
      await user("olive", "operator");
      await h.client.call("profiles.patch", {
        params: { name: "acct-a" },
        body: { set: { proxy: "http://proxy.example.com:8080", proxyBypass: ["direct.example.net"] } },
      });
      const run = await waitingRun();
      const { session } = await sessionFor(run, name);
      const claimId = await claim(run, session);
      const paths = ["/api/session?link=1", `/api/runs/${run}`];
      if (name) paths.push(`/api/runs/${run}/log`, `/api/runs/${run}/secrets`, "/api/automations/manual");
      const bodies = await Promise.all(paths.map(async (path) => (await send("GET", path, { link: session })).text()));
      const released = await send("POST", `/api/runs/${run}/release`, { link: session, body: { claim: claimId } });
      expect(released.status).toBe(200);
      for (const body of [...bodies, await released.text()]) expect(body).not.toMatch(/proxy|direct\.example\.net/i);
    });
  }

  for (const name of [undefined, "olive"]) {
    it(`never interrupts a running script by claiming, ${name ? "with" : "without"} a sign-in`, async () => {
      await user("olive", "operator");
      const run = await waitingRun();
      const { session } = await sessionFor(run, name);
      await h.client.call("runs.resume", { params: { id: run }, body: {} });
      await expect.poll(() => status(run), { timeout: 30_000 }).toBe("running");
      const res = await send("POST", `/api/runs/${run}/claim`, { link: session, body: { as: "me" } });
      expect(res.status, await res.clone().text()).toBe(409);
      expect((await h.repos.runs.get(run))?.controlRequest).toBeNull();
    });
  }

  it("lets a link replace its own claim, and nobody else's", async () => {
    await anonymousOn();
    const run = await waitingRun();
    const { session } = await sessionFor(run);
    const other = await sessionFor(run);
    const claimBy = (link: string) => send("POST", `/api/runs/${run}/claim`, { link, body: { as: "me" } });
    const touch = async (claim: string) => (await send("POST", `/api/runs/${run}/touch`, { link: session, body: { claim } })).status;

    const first = (await (await claimBy(session)).json()) as { claimId: string };
    const second = await claimBy(session);
    expect(second.status).toBe(200);
    const { claimId } = (await second.json()) as { claimId: string };
    expect(await touch(first.claimId)).toBe(409);
    expect(await touch(claimId)).toBe(200);

    expect((await claimBy(other.session)).status).toBe(409);
    await expect(h.client.call("runs.claim", { params: { id: run }, body: { as: "me" } })).rejects.toThrow("is controlled by");
    await h.client.call("runs.release", { params: { id: run }, body: { claim: claimId } });
    await h.client.call("runs.claim", { params: { id: run }, body: { as: "me" } });
    expect((await claimBy(session)).status).toBe(409);
  });

  it("makes no claim for a link revoked while the claim was on its way", async () => {
    const run = await waitingRun();
    const { id, session } = await sessionFor(run);
    const real = h.runs.claim;
    vi.spyOn(h.runs, "claim").mockImplementationOnce(async (...args) => {
      await h.client.call("links.revoke", { params: { id } });
      return real(...args);
    });
    const res = await send("POST", `/api/runs/${run}/claim`, { link: session, body: { as: "me" } });
    expect(res.status, await res.clone().text()).toBe(401);
    expect((await h.repos.runs.get(run))?.controller).toBeNull();
  });

  it("checks a password that was typed, whoever the browser is signed in as", async () => {
    await user("olive", "operator");
    await user("alex", "operator");
    const run = await waitingRun();
    const cookie = await signedIn("alex");
    const link = await makeLink(run);
    const secret = secretOf(link.url);
    const wrong = await use(secret, { user: "olive", password: "not the password" }, { cookie });
    expect(wrong.status).toBe(401);
    const res = await use(secret, { user: "olive", password: PASSWORD }, { cookie });
    expect(((await res.json()) as { name: string }).name).toContain("olive");
  });

  it("gives no session for a password changed while it was being checked", async () => {
    await user("olive", "operator");
    const link = await makeLink(await waitingRun());
    const real = h.auth.signIn;
    vi.spyOn(h.auth, "signIn").mockImplementationOnce(async (...args) => {
      const found = await real(...args);
      await h.client.call("users.update", { params: { name: "olive" }, body: { password: "another made up password" } });
      return found;
    });
    const res = await use(secretOf(link.url), { user: "olive", password: PASSWORD });
    expect(res.status, await res.clone().text()).toBe(401);
    expect(cookieOf(res, "baton_link")).toBe("");
  });

  it("isn't opened, or counted as a wrong try, by another site's page", async () => {
    const link = await makeLink(await waitingRun());
    for (let i = 0; i < 30; i++) {
      const res = await send("POST", "/api/link/open", { web: false, body: { secret: "no such link" } });
      expect(res.status).toBe(403);
    }
    expect((await send("POST", "/api/link/open", { body: { secret: secretOf(link.url) } })).status).toBe(200);
  });

  it("says that someone is in control, without a name, and offers a browser its own session again", async () => {
    await anonymousOn();
    const run = await waitingRun();
    const link = await makeLink(run);
    const open = async (more: Sent = {}) => send("POST", "/api/link/open", { ...more, body: { secret: secretOf(link.url) } });
    await h.client.call("runs.claim", { params: { id: run }, body: { as: "somebody" } });
    const before = await open();
    const body = await before.text();
    expect(JSON.parse(body)).toMatchObject({ controlled: true, session: null });
    expect(body).not.toContain("somebody");
    const session = cookieOf(await use(secretOf(link.url)), "baton_link");
    const again = await open({ headers: { cookie: `baton_link=${session}` } });
    expect(again.status, await again.clone().text()).toBe(200);
    expect(await again.json()).toMatchObject({ session: { runId: run } });
    // Another link's session, or none: the one answer, as before.
    expect((await open()).status).toBe(404);
  });

  it("is nothing without the page saying it is for the link, and lowers even an admin's sign-in", async () => {
    const run = await waitingRun();
    await user("ada", "admin");
    const { session } = await sessionFor(run, "ada");
    // The link's cookie alone signs nobody in.
    const bare = await h.app.request(`/api/runs/${run}`, { headers: { cookie: `baton_link=${session}` } });
    expect(bare.status).toBe(401);
    const cookie = await signedIn("ada");
    expect((await send("GET", "/api/users", { cookie, link: session })).status).toBe(403);
    expect((await send("GET", "/api/users", { cookie })).status).toBe(200);
    // And saying so with no session isn't the sign-in either.
    expect((await send("GET", "/api/users", { cookie, headers: { [LINK_REQUEST_HEADER]: "1" } })).status).toBe(401);
  });

  it("without a sign-in can't fill a stored secret, upload, choose a step or ask a running script", async () => {
    const run = await waitingRun();
    const { session } = await sessionFor(run);
    const claimId = await claim(run, session);
    const post = (path: string, body: object) => send("POST", `/api/runs/${run}/${path}`, { link: session, body });
    for (const command of [
      { kind: "fillSecret", target: { label: "Password" }, secret: "pw" },
      { kind: "batch", commands: [{ kind: "upload", target: { label: "File" }, files: ["a.txt"] }] },
      { kind: "eval", code: "1" },
    ])
      expect((await post("page", { claim: claimId, command })).status, command.kind).toBe(403);
    expect((await post("resume", { claim: claimId, from: "start" })).status).toBe(403);
    expect((await post("claim", { as: "me", when: "now" })).status).toBe(403);
  });

  it("acts only by its own claim, and takes nobody's run from them", async () => {
    const run = await waitingRun();
    const { session } = await sessionFor(run);
    const theirs = (await h.client.call("runs.claim", { params: { id: run }, body: { as: "reader" } })).claimId;
    const post = (path: string, body: object) => send("POST", `/api/runs/${run}/${path}`, { link: session, body });
    expect(await answer(await post("claim", { as: "me" }))).toEqual([409, expect.stringContaining("is controlled by reader")]);
    for (const path of ["touch", "release", "resume", "park"]) expect((await post(path, { claim: theirs })).status, path).toBe(409);
    for (const path of ["resume", "park"]) expect((await post(path, {})).status, path).toBe(409);
    expect((await h.client.call("runs.get", { params: { id: run } })).controller?.name).toBe("reader");
    await h.client.call("runs.release", { params: { id: run }, body: { claim: theirs } });
    const mine = await claim(run, session);
    const held = await h.client.call("runs.get", { params: { id: run } });
    expect(held.controller?.name).toMatch(/^link [\w-]{1,8}$/);
    expect((await post("resume", { claim: mine })).status).toBe(200);
  });

  it("shows the person's name and the link's id on the run and in the audit log", async () => {
    const run = await waitingRun();
    await user("olive", "operator");
    const { session, id } = await sessionFor(run, "olive");
    await claim(run, session);
    const held = await h.client.call("runs.get", { params: { id: run } });
    expect(held.controller?.name).toBe(`olive (link ${id.slice(0, 8)})`);
    const [entry] = await h.audit.page({ action: "run.claim" }, { limit: 1 });
    expect(entry).toMatchObject({ user: "olive", via: `link:${id}` });
  });

  it("opens the live view for its one run", async () => {
    const run = await waitingRun();
    const { session, id } = await sessionFor(run);
    const live = liveRoute();
    await live.open(session);
    expect(live.seen).toMatchObject({ entry: { kind: "run", user: `link:${id}`, run }, name: `link ${id.slice(0, 8)}` });
    live.close();
  });

  it("finds no other run held by the same user for the live view", async () => {
    const run = await waitingRun();
    const claimed = await h.client.call("runs.claim", { params: { id: run }, body: { as: "me" } });
    await user("olive", "operator");
    const olive = h.as(await signedIn("olive"));
    await h.client.call("runs.release", { params: { id: run }, body: { claim: claimed.claimId } });
    const held = await olive.call("runs.claim", { params: { id: run }, body: { as: "me" } }).catch(() => null);
    const claims = new Set([held?.claimId ?? ""]);
    const oliveId = (await h.repos.users.byName("olive"))?.id ?? "";
    expect(await h.runs.heldRun("acct-a", claims, oliveId, run)).toMatchObject({ run });
    expect(await h.runs.heldRun("acct-a", claims, oliveId, "another run")).toBeNull();
  });
});

async function automationFile(): Promise<string> {
  const path = join(h.dir, "upload-listing.ts");
  await writeFile(path, "");
  const { sampleInfo } = await import("../testing/api-harness.ts");
  h.runProcesses.infos.set(path, sampleInfo("upload-listing"));
  return path;
}

describe("when a link's session ends", { timeout: 120_000 }, () => {
  const ways: [string, (s: { run: string; id: string }) => Promise<unknown>][] = [
    ["after 60 minutes", async () => h.advance(LINK_SESSION_MS)],
    ["when the run is over", ({ run }) => h.client.call("runs.stop", { params: { id: run } })],
    ["when its link is revoked", ({ id }) => h.client.call("links.revoke", { params: { id } })],
    ["when the setting is switched off", () => h.client.call("settings.patch", { body: { set: { linksWithoutSignIn: false } } })],
    ["when the licence ends", () => h.client.call("licence.delete")],
  ];
  it.each(ways)("ends %s, with its live view and its claim", async (_name, end) => {
    const run = await waitingRun();
    const { session, id } = await sessionFor(run);
    await claim(run, session);
    const live = liveRoute();
    await live.open(session);
    await end({ run, id });
    expect((await send("GET", `/api/runs/${run}`, { link: session })).status).toBe(401);
    await expect.poll(() => live.seen.closed, { timeout: 30_000 }).toMatch("session ended");
    await h.links.recheck();
    expect((await h.client.call("runs.get", { params: { id: run } })).controller).toBeNull();
  });

  const userWays: [string, () => Promise<unknown>][] = [
    ["is disabled", () => h.client.call("users.update", { params: { name: "olive" }, body: { disabled: true } })],
    ["is removed", () => h.client.call("users.delete", { params: { name: "olive" } })],
    ["gets another password", () => h.client.call("users.update", { params: { name: "olive" }, body: { password: `${PASSWORD} 2` } })],
    ["gets another role", () => h.client.call("users.update", { params: { name: "olive" }, body: { role: "developer" } })],
  ];
  it.each(userWays)("ends when its user %s, and stays ended", async (_name, change) => {
    const run = await waitingRun();
    await user("olive", "operator");
    const { session } = await sessionFor(run, "olive");
    await change();
    expect(await sees(run, session)).toBe(401);
    expect((await h.repos.links.live("2026-11-22T10:00:00.000Z")).filter((l) => l.session)).toEqual([]);
  });

  it("ends when the browser that pressed the button is signed out, or itself", async () => {
    const run = await waitingRun();
    await user("olive", "operator");
    const cookie = await signedIn("olive");
    const link = await makeLink(run);
    const session = cookieOf(await use(secretOf(link.url), {}, { cookie }), "baton_link");
    await send("DELETE", "/api/session", { cookie });
    expect(await sees(run, session)).toBe(401);
    const second = await sessionFor(run, "olive");
    expect((await send("DELETE", "/api/session", { link: second.session })).status).toBe(200);
    expect(await sees(run, second.session)).toBe(401);
  });

  it("ends with a link whose maker is disabled, and such a link can't be used", async () => {
    const run = await waitingRun();
    await user("olive", "operator");
    const res = await send("POST", `/api/runs/${run}/links`, { cookie: await signedIn("olive") });
    const { url } = (await res.json()) as { url: string };
    await h.client.call("users.update", { params: { name: "olive" }, body: { disabled: true } });
    await h.client.call("users.update", { params: { name: "olive" }, body: { disabled: false } });
    expect((await use(secretOf(url), { password: TEST_PASSWORD, user: "admin" })).status).toBe(404);
  });

  it("goes on after a restart", async () => {
    const home = join(h.dir, "restart");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(home);
    const first = await apiHarness({ home, licenceKeys: keys.publicKeys });
    await first.client.call("licence.set", { body: { key: keys.licence() } });
    await first.client.call("settings.patch", { body: { set: { linksWithoutSignIn: true } } });
    const kept = h;
    h = first;
    await h.client.call("groups.create", { body: { name: "team" } });
    await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
    const run = await waitingRun();
    const used = await sessionFor(run);
    const open = await makeLink(run);
    await first.close();
    h = await apiHarness({ home, licenceKeys: keys.publicKeys });
    expect(await sees(run, used.session)).toBe(200);
    expect((await use(secretOf(used.url))).status).toBe(404);
    expect((await use(secretOf(open.url))).status).toBe(200);
    await h.close();
    h = kept;
  });
});

describe("the secrets of a link", { timeout: 120_000 }, () => {
  it("are in no audit entry, event, run log, list or error", async () => {
    const run = await waitingRun();
    const { session, url, id } = await sessionFor(run);
    const secret = secretOf(url);
    const claimId = await claim(run, session);
    const texts = [
      await (await use(secret)).text(),
      await (await send("POST", "/api/link/open", { body: { secret } })).text(),
      await (await send("GET", "/api/session", { link: session })).text(),
      JSON.stringify(await h.client.call("links.list")),
    ];
    await send("POST", `/api/runs/${run}/resume`, { link: session, body: { claim: claimId } });
    await h.client.call("links.revoke", { params: { id } });
    texts.push(
      JSON.stringify(await h.audit.page({}, { limit: 1000 })),
      JSON.stringify(await h.client.call("events.list", { query: { limit: 1000 } })),
      JSON.stringify(await h.client.call("runs.log", { params: { id: run }, query: {} })),
      JSON.stringify(await h.repos.links.byId(id)),
      errors.join("\n"),
    );
    for (const text of texts) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain(session);
    }
  });

  it("lists open and used links for admins", async () => {
    const run = await waitingRun();
    const used = await sessionFor(run);
    const open = await makeLink(run);
    expect((await h.client.call("links.list")).map((l) => [l.id, l.state, l.usedBy])).toEqual([
      [used.id, "in_use", "no sign-in"],
      [open.id, "open", null],
    ]);
  });
});
