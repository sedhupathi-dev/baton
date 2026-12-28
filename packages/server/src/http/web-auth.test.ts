import { ApiError, createClient, WEB_REQUEST_HEADER } from "@baton/shared";
import { afterEach, describe, expect, it } from "vitest";
import { type ApiHarness, apiHarness, TEST_PASSWORD } from "../testing/api-harness.ts";
import { isLanAddress } from "./network.ts";
import { deviceName, LOCAL_ENV } from "./web-auth.ts";

describe("isLanAddress", () => {
  it.each(["127.0.0.1", "::1", "::ffff:127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.20", "::ffff:192.168.0.10"])(
    "allows %s",
    (ip) => {
      expect(isLanAddress(ip)).toBe(true);
    },
  );
  it.each(["8.8.8.8", "172.32.0.1", "172.15.255.255", "100.64.0.1", "2001:db8::1", "fe80::1", "", "not an ip", "192.168.0.256"])(
    "refuses %s",
    (ip) => {
      expect(isLanAddress(ip)).toBe(false);
    },
  );
  it("refuses an unknown address", () => {
    expect(isLanAddress(undefined)).toBe(false);
  });
});

describe("deviceName", () => {
  it("names the browser and system", () => {
    expect(deviceName("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0 Safari/537.36")).toBe(
      "web · Chrome on Linux",
    );
    expect(deviceName(undefined)).toBe("web · browser");
  });
});

let h: ApiHarness | undefined;
afterEach(() => h?.cleanup());

describe("web sign-in", () => {
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    h?.app.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("sets an HttpOnly, SameSite=Strict cookie that signs the device in", async () => {
    h = await apiHarness();
    const res = await post("/api/session", { password: TEST_PASSWORD });
    expect(res?.status).toBe(200);
    const cookie = res?.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^baton_session=bt_[^;]+;/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    const session = cookie.split(";")[0] ?? "";
    const me = await h.app.request("/api/session", { headers: { cookie: session } });
    expect(await me.json()).toEqual({ signedIn: true, name: "admin", role: "admin" });
    expect((await h.app.request("/api/groups", { headers: { cookie: session } })).status).toBe(200);
    const tokens = await h.client.call("tokens.list");
    expect(tokens.map((t) => t.name)).toContain("web · browser");
  });

  it("refuses cookie-signed changes without the web UI's header", async () => {
    h = await apiHarness();
    const session = ((await post("/api/session", { password: TEST_PASSWORD }))?.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const forged = await post("/api/groups", { name: "x" }, { cookie: session });
    expect(forged?.status).toBe(403);
    const real = await post("/api/groups", { name: "x" }, { cookie: session, [WEB_REQUEST_HEADER]: "1" });
    expect(real?.status).toBe(200);
  });

  it("signs out: revokes the token and clears the cookie", async () => {
    h = await apiHarness();
    const session = ((await post("/api/session", { password: TEST_PASSWORD }))?.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const out = await h.app.request("/api/session", { method: "DELETE", headers: { cookie: session, [WEB_REQUEST_HEADER]: "1" } });
    expect(out.headers.get("set-cookie")).toMatch(/baton_session=;/);
    expect(await (await h.app.request("/api/session", { headers: { cookie: session } })).json()).toEqual({ signedIn: false });
  });

  it("refuses a wrong password", async () => {
    h = await apiHarness();
    expect((await post("/api/session", { password: "wrong one" }))?.status).toBe(401);
  });

  it('refuses "web · " prefix on tokens.create (token and password login), while session.create still uses it', async () => {
    h = await apiHarness();
    await h.client.call("settings.patch", { body: { set: { remoteApi: true } } });
    await expect(h.client.call("tokens.create", { body: { name: "web · Chrome on Linux" } })).rejects.toMatchObject({
      code: "invalid",
      message: expect.stringMatching(/web · /),
    });
    await expect(h.remoteAnon.call("tokens.create", { body: { name: "  web · forged", password: TEST_PASSWORD } })).rejects.toMatchObject({
      code: "invalid",
      message: expect.stringMatching(/web · /),
    });
    // Web sign-in itself still creates a "web · " session token.
    const res = await post("/api/session", { password: TEST_PASSWORD });
    expect(res?.status).toBe(200);
    const tokens = await h.client.call("tokens.list");
    expect(tokens.some((t) => t.name === "web · browser")).toBe(true);
  });
});

describe("LAN only", () => {
  it("answers private addresses and refuses others, on every route", async () => {
    h = await apiHarness({ remoteAddress: (c) => c.req.header("x-test-ip") });
    expect((await h.app.request("/api/health", { headers: { "x-test-ip": "192.168.0.20" } })).status).toBe(200);
    const outside = await h.app.request("/api/health", { headers: { "x-test-ip": "203.0.113.7" } });
    expect(outside.status).toBe(403);
    expect(await outside.json()).toMatchObject({ error: "forbidden" });
    expect((await h.app.request("/anything", { headers: { "x-test-ip": "203.0.113.7" } })).status).toBe(403);
  });
});

describe("connections", () => {
  it("answers the local socket without any sign-in", async () => {
    h = await apiHarness();
    const local = createClient({
      url: "http://baton",
      fetch: (input, init) => h?.app.request(String(input), init, LOCAL_ENV) as Promise<Response>,
    });
    expect(await local.call("groups.list")).toEqual([]);
  });

  it("refuses token calls over the network until the remote API is turned on", async () => {
    h = await apiHarness();
    const refused = await h.remote.call("groups.list").catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiError);
    expect((refused as ApiError).code).toBe("forbidden");
    expect((refused as ApiError).message).toMatch(/remote API is off/);
    const login = await h.remoteAnon.call("tokens.create", { body: { name: "laptop", password: TEST_PASSWORD } }).catch((e: unknown) => e);
    expect((login as ApiError).code).toBe("forbidden");

    await h.client.call("settings.patch", { body: { set: { remoteApi: true } } });
    expect(await h.remote.call("groups.list")).toEqual([]);
    const made = await h.remoteAnon.call("tokens.create", { body: { name: "laptop", password: TEST_PASSWORD } });
    expect(made.token).toMatch(/^bt_/);
  });

  it("keeps the web UI's password sign-in working with the remote API off", async () => {
    h = await apiHarness();
    const res = await h.app.request("/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: TEST_PASSWORD }),
    });
    const session = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    expect((await h.app.request("/api/groups", { headers: { cookie: session } })).status).toBe(200);

    // The web UI can make a token too: it works on the baton machine, and not from another one until that's turned on.
    const made = await h.app.request("/api/tokens", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: session, [WEB_REQUEST_HEADER]: "1" },
      body: JSON.stringify({ name: "agent-1", scope: "agent" }),
    });
    expect(made.status).toBe(200);
    const headers = { authorization: `Bearer ${((await made.json()) as { token: string }).token}` };
    expect((await h.app.request("/api/status", { headers }, LOCAL_ENV)).status).toBe(200);
    expect((await h.app.request("/api/status", { headers })).status).toBe(403);
  });
});
