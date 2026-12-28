import { describe, expect, it } from "vitest";
import { buildPath, createClient } from "./client.ts";
import { ApiError } from "./errors.ts";

type Seen = { url: string; init: RequestInit };

function fakeFetch(status: number, body: unknown, seen: Seen[] = []) {
  const f: typeof fetch = async (input, init) => {
    seen.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  return f;
}

const group = { name: "team", createdAt: "2026-11-22T10:00:00.000Z", profiles: 2, settings: {} };

describe("buildPath", () => {
  it("fills and encodes params", () => {
    expect(buildPath("/api/profiles/:name/browser", { name: "acct a" })).toBe("/api/profiles/acct%20a/browser");
  });
  it("refuses a missing param", () => {
    expect(() => buildPath("/api/groups/:name", {})).toThrow(/missing path parameter "name"/);
  });
});

describe("createClient", () => {
  it("sends the token, method, path and query", async () => {
    const seen: Seen[] = [];
    const client = createClient({ url: "http://h:4700/", token: "bt_x", fetch: fakeFetch(200, { ok: true }, seen) });
    await client.call("browser.close", { params: { name: "acct-a" }, query: { force: true } });
    expect(seen[0]?.url).toBe("http://h:4700/api/profiles/acct-a/browser?force=true");
    expect(seen[0]?.init.method).toBe("DELETE");
    const headers = seen[0]?.init.headers as Record<string, string> | undefined;
    expect(headers?.authorization).toBe("Bearer bt_x");
  });
  it("returns the validated response", async () => {
    const client = createClient({ url: "http://h", fetch: fakeFetch(200, group) });
    const g = await client.call("groups.get", { params: { name: "team" } });
    expect(g.profiles).toBe(2);
  });
  it("rejects a response that doesn't match the schema", async () => {
    const client = createClient({ url: "http://h", fetch: fakeFetch(200, { ...group, profiles: "two" }) });
    await expect(client.call("groups.get", { params: { name: "team" } })).rejects.toThrow();
  });
  it("turns API errors into ApiError with code and details", async () => {
    const details = { open: 2, max: 2, browsers: ["acct-a", "acct-b"], machine: null };
    const client = createClient({ url: "http://h", fetch: fakeFetch(409, { error: "over_limit", message: "full", details }) });
    const err = await client.call("browser.open", { params: { name: "acct-c" }, body: {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: "over_limit", status: 409, details });
  });
  it("explains an unreachable server", async () => {
    const down: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };
    await expect(createClient({ url: "http://h", fetch: down }).call("health")).rejects.toThrow(/could not reach baton at http:\/\/h/);
  });
  it("checks inputs at compile time", () => {
    const client = createClient({ url: "http://h", fetch: fakeFetch(200, group) });
    const typeChecksOnly = () => {
      // @ts-expect-error params are required for this route
      void client.call("groups.get");
      // @ts-expect-error unknown route
      void client.call("groups.nope");
      // @ts-expect-error wrong body field
      void client.call("browser.open", { params: { name: "a" }, body: { overlimit: true } });
      void client.call("health");
    };
    expect(typeof typeChecksOnly).toBe("function");
  });
  it("fetches binary files with the same auth and error handling", async () => {
    const seen: Seen[] = [];
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const binFetch: typeof fetch = async (input, init) => {
      seen.push({ url: String(input), init: init ?? {} });
      return new Response(bytes, { status: 200, headers: { "content-type": "image/png; charset=binary" } });
    };
    const client = createClient({ url: "http://h:4700/", token: "bt_x", fetch: binFetch });
    const file = await client.fetchFile("/api/runs/r1/files/shot.png");
    expect(seen[0]?.url).toBe("http://h:4700/api/runs/r1/files/shot.png");
    expect((seen[0]?.init.headers as Record<string, string>)?.authorization).toBe("Bearer bt_x");
    expect(file.contentType).toBe("image/png");
    expect(Array.from(file.data)).toEqual([137, 80, 78, 71]);
  });
});
