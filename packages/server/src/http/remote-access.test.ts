/** The API as reached through a trusted proxy: who gets in, cookies, headers, sessions and sign-in limits. */
import { WEB_REQUEST_HEADER } from "@baton/shared";
import { afterEach, describe, expect, it } from "vitest";
import { type ApiHarness, apiHarness, TEST_PASSWORD } from "../testing/api-harness.ts";
import type { SourceConfig } from "./request-source.ts";
import { LOCAL_ENV } from "./web-auth.ts";

const DAY = 24 * 60 * 60 * 1000;
const PROXY = "192.168.1.2";
const LAN = "192.168.1.50";
const NET = "203.0.113.7";
const CONFIG: SourceConfig = { trustedProxies: [PROXY], publicUrl: "https://baton.example.com", machineNames: ["box"] };

let h: ApiHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const start = async () => {
  h = await apiHarness({ remoteAddress: (c) => c.req.header("x-test-ip"), sourceConfig: CONFIG });
  return h;
};

/** Headers of a request the proxy passes on for someone outside. */
const outside = (client = NET) => ({
  "x-test-ip": PROXY,
  "x-forwarded-for": client,
  "x-forwarded-proto": "https",
  host: "baton.example.com",
});
const lan = { "x-test-ip": LAN, host: "box:4700" };

type Options = { method?: string; body?: unknown; headers?: Record<string, string> };
async function call(path: string, from: Record<string, string>, { method, body, headers = {} }: Options = {}) {
  if (!h) throw new Error("not started");
  return h.app.request(path, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json", [WEB_REQUEST_HEADER]: "1", ...from, ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const signIn = async (from: Record<string, string>, password = TEST_PASSWORD) => {
  const res = await call("/api/session", from, { body: { password } });
  const set = res.headers.get("set-cookie") ?? "";
  return { res, set, cookie: set.split(";")[0] ?? "" };
};
const signedIn = async (from: Record<string, string>, cookie: string) =>
  ((await (await call("/api/session", from, { headers: { cookie } })).json()) as { signedIn: boolean }).signedIn;
const events = async (type: string) => (await h?.repos.events.list())?.filter((e) => e.type === type) ?? [];

describe("who gets in", () => {
  it("lets the outside in only through the proxy, over https, for publicUrl", async () => {
    await start();
    expect((await call("/api/health", outside())).status).toBe(200);
    expect((await call("/api/health", { "x-test-ip": NET, host: "baton.example.com" })).status).toBe(403);
    expect((await call("/api/health", { ...outside(), "x-forwarded-proto": "http" })).status).toBe(403);
    expect((await call("/api/health", { ...outside(), host: "203.0.113.200" })).status).toBe(403);
    // Forged by the client itself: not read, so it counts as the address it comes from.
    expect((await call("/api/health", { ...outside(), "x-test-ip": NET, "x-forwarded-for": LAN })).status).toBe(403);
    expect((await call("/api/health", { ...lan, "x-forwarded-for": NET, "x-forwarded-proto": "https" })).status).toBe(200);
  });

  it("refuses names it doesn't know, with a way out", async () => {
    await start();
    const res = await call("/api/health", { "x-test-ip": LAN, host: "evil.example.net" });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ message: expect.stringMatching(/doesn't know the name.*publicUrl/) });
  });
});

describe("cookies and headers", () => {
  it("uses a __Host- cookie with Secure over https, and the old one on plain http", async () => {
    await start();
    const secure = await signIn(outside());
    expect(secure.set).toMatch(/^__Host-baton_session=bt_/);
    for (const flag of [/; Secure/, /; HttpOnly/, /; SameSite=Strict/, /; Path=\//]) expect(secure.set).toMatch(flag);
    expect(secure.set).not.toMatch(/Domain=/);
    const plain = await signIn(lan);
    expect(plain.set).toMatch(/^baton_session=bt_/);
    expect(plain.set).not.toMatch(/Secure/);
    expect(await signedIn(outside(), secure.cookie)).toBe(true);
    expect(await signedIn(lan, plain.cookie)).toBe(true);
    // Over https a cookie by the old name, which other hosts of the domain could plant, isn't read.
    expect(await signedIn(outside(), plain.cookie)).toBe(false);
  });

  it("clears both cookies when signing out", async () => {
    await start();
    const { cookie } = await signIn(outside());
    const res = await call("/api/session", outside(), { method: "DELETE", headers: { cookie } });
    const cleared = res.headers.getSetCookie();
    expect(cleared).toHaveLength(2);
    expect(cleared[0]).toMatch(/^baton_session=; Max-Age=0; Path=\//);
    expect(cleared[1]).toMatch(/^__Host-baton_session=; Max-Age=0; Path=\/; Secure/);
    expect(await signedIn(outside(), cookie)).toBe(false);
  });

  it("sends the security headers on every answer, HSTS only through the proxy over https", async () => {
    await start();
    for (const res of [await call("/api/health", outside()), await call("/api/nothing", outside()), await call("/api/groups", outside())]) {
      expect(res.headers.get("content-security-policy")).toMatch(/script-src 'self';/);
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("strict-transport-security")).toMatch(/max-age=\d+/);
    }
    const direct = await call("/api/health", lan);
    expect(direct.headers.get("x-frame-options")).toBe("DENY");
    expect(direct.headers.get("strict-transport-security")).toBeNull();
    const refused = await call("/api/health", { "x-test-ip": NET });
    expect(refused.headers.get("x-frame-options")).toBe("DENY");
  });
});

describe("sessions end", () => {
  it("after 30 days unused or 90 in all at home; after 7 and 30 from outside", async () => {
    const t = await start();
    const { cookie } = await signIn(lan);
    const secure = await signIn(outside());
    t.advance(8 * DAY);
    expect(await signedIn(outside(), secure.cookie)).toBe(false);
    expect(await signedIn(lan, cookie)).toBe(true);
    for (let i = 0; i < 4; i++) {
      t.advance(20 * DAY);
      expect(await signedIn(lan, cookie)).toBe(true);
    }
    t.advance(2 * DAY); // day 90
    expect(await signedIn(lan, cookie)).toBe(false);
  });

  it("follows the settings, and leaves API tokens alone", async () => {
    const t = await start();
    const { cookie } = await signIn(lan);
    await t.client.call("settings.patch", { body: { set: { sessionIdleDays: 1 } } });
    t.advance(2 * DAY);
    expect(await signedIn(lan, cookie)).toBe(false);
    t.advance(1000 * DAY);
    expect(await t.client.call("groups.list")).toEqual([]);
  });

  it("cuts an open live view and removes the session", async () => {
    const t = await start();
    const { cookie } = await signIn(lan);
    const secret = cookie.split("=")[1] ?? "";
    let cut = 0;
    t.auth.watch(
      secret,
      () => true,
      () => cut++,
    );
    let cutOutside = 0;
    t.auth.watch(
      secret,
      () => true,
      () => cutOutside++,
      { outside: true },
    );
    t.advance(8 * DAY);
    await t.auth.recheck();
    expect([cut, cutOutside]).toEqual([0, 1]);
    t.advance(30 * DAY);
    await t.auth.recheck();
    expect(cut).toBe(1);
    expect((await t.repos.tokens.list({ kind: "session" })).length).toBe(0);
    expect((await t.repos.tokens.list({ kind: "api" })).length).toBe(1);
  });
});

describe("sign-in limits", () => {
  it("answers 429 without checking, on every way of giving a password", async () => {
    const t = await start();
    for (let i = 0; i < 5; i++) expect((await signIn(outside(), "not it at all")).res.status).toBe(401);
    const blocked = (await signIn(outside())).res;
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("30");
    expect(await blocked.json()).toMatchObject({ error: "too_many" });
    // Forging the address in front doesn't help: the proxy's own entry is the one that counts.
    expect((await signIn(outside(`198.51.100.9, ${NET}`))).res.status).toBe(429);
    await t.client.call("settings.patch", { body: { set: { remoteApi: true, remoteApiFromInternet: true } } });
    const token = await call("/api/tokens", outside(), { body: { name: "cli", password: TEST_PASSWORD } });
    expect(token.status).toBe(429);
    t.advance(30_000);
    expect((await signIn(outside())).res.status).toBe(200);
  });

  it("limits changing one's own password too", async () => {
    await start();
    const { cookie } = await signIn(lan);
    const change = (old: string) => call("/api/me/password", lan, { headers: { cookie }, body: { old, password: "another long one" } });
    for (let i = 0; i < 5; i++) expect((await change("not it at all")).status).toBe(403);
    expect((await change(TEST_PASSWORD)).status).toBe(429);
  });

  it("has no limit on the local socket", async () => {
    const t = await start();
    const post = (password: string) =>
      t.app.request(
        "/api/session",
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }) },
        LOCAL_ENV,
      );
    for (let i = 0; i < 8; i++) expect((await post("not it at all")).status).toBe(401);
    expect((await post(TEST_PASSWORD)).status).toBe(200);
  });

  it("records failures once a minute per address, with a short name, and sign-ins with the device", async () => {
    const t = await start();
    const wrong = () => call("/api/session", outside(), { body: { user: "n".repeat(100), password: "not it at all" } });
    await wrong();
    await wrong();
    expect(await events("login.failed")).toMatchObject([{ subject: "n".repeat(60), data: { name: "n".repeat(60), address: NET } }]);
    t.advance(60_000);
    await wrong();
    expect(await events("login.failed")).toHaveLength(2);
    await signIn(lan);
    expect((await events("login.ok")).at(-1)).toMatchObject({ data: { name: "admin", device: "web · browser", address: LAN } });
    expect(JSON.stringify(await events("login.failed"))).not.toContain("not it at all");
  });
});

describe("the API from outside", () => {
  it("needs remoteApiFromInternet as well as remoteApi", async () => {
    const t = await start();
    const bearer = { authorization: `Bearer ${t.token}` };
    const get = (from: Record<string, string>) => call("/api/groups", from, { headers: bearer });
    const make = () => call("/api/tokens", outside(), { body: { name: "cli", password: TEST_PASSWORD } });
    const set = (patch: Record<string, boolean>) => t.client.call("settings.patch", { body: { set: patch } });

    await set({ remoteApi: true });
    expect((await get(lan)).status).toBe(200);
    expect((await get(outside())).status).toBe(403);
    expect((await make()).status).toBe(403);
    await set({ remoteApi: false, remoteApiFromInternet: true });
    expect((await get(outside())).status).toBe(403);
    await set({ remoteApi: true });
    expect((await get(outside())).status).toBe(200);
    expect((await make()).status).toBe(200);
  });

  it("counts a session token sent as a bearer token as the API", async () => {
    const t = await start();
    const { cookie } = await signIn(outside());
    await t.client.call("settings.patch", { body: { set: { remoteApi: true } } });
    const res = await call("/api/groups", outside(), { headers: { authorization: `Bearer ${cookie.split("=")[1]}` } });
    expect(res.status).toBe(403);
  });
});
