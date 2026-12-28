import { writeFile } from "node:fs/promises";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { WEB_REQUEST_HEADER } from "@baton/shared";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { type ApiHarness, apiHarness, sampleInfo, TEST_PASSWORD } from "../testing/api-harness.ts";
import { BODY_BYTES, RUN_INPUT_BODY_BYTES, SMALL_BODY_BYTES } from "./body.ts";
import { LOCAL_ENV } from "./web-auth.ts";

let h: ApiHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

/** A JSON object of exactly `bytes` bytes: the fields given, padded with spaces. */
const padded = (bytes: number, fields: object = {}) => {
  const json = JSON.stringify(fields);
  return `${json.slice(0, -1)}${" ".repeat(bytes - json.length)}}`;
};

/** A body that doesn't say its size, in pieces; `pulled` counts what was asked for. */
function chunked(text: string) {
  const bytes = new TextEncoder().encode(text);
  const pulled = { bytes: 0 };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulled.bytes >= bytes.length) return controller.close();
        const piece = bytes.subarray(pulled.bytes, pulled.bytes + 4096);
        pulled.bytes += piece.length;
        controller.enqueue(piece);
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, pulled };
}

async function post(path: string, body: string | ReadableStream, headers: Record<string, string> = {}, env?: object) {
  if (!h) throw new Error("not started");
  const length: Record<string, string> = typeof body === "string" ? { "content-length": String(body.length) } : {};
  const init = { method: "POST", body, duplex: "half", headers: { "content-type": "application/json", ...length, ...headers } };
  return h.app.request(path, init as RequestInit, env);
}

const signIn = async () => {
  const res = await post("/api/session", JSON.stringify({ password: TEST_PASSWORD }));
  return { cookie: (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "", [WEB_REQUEST_HEADER]: "1" };
};

describe("request size", () => {
  it.each(["/api/session", "/api/tokens"])("takes 16 KB and no more at %s, however it is sent, signed in or not", async (path) => {
    h = await apiHarness();
    await h.client.call("settings.patch", { body: { set: { remoteApi: true } } });
    const fields = path === "/api/session" ? { password: TEST_PASSWORD } : { name: "cli", password: TEST_PASSWORD };
    for (const headers of [{}, await signIn()]) {
      expect((await post(path, padded(SMALL_BODY_BYTES, fields), headers)).status).toBe(200);
      const over = await post(path, padded(SMALL_BODY_BYTES + 1, fields), headers);
      expect(over.status).toBe(413);
      expect(await over.json()).toEqual({ error: "too_large", message: "the request is too big: at most 16 KB here" });
      expect((await post(path, chunked(padded(SMALL_BODY_BYTES, fields)).stream, headers)).status).toBe(200);
      expect((await post(path, chunked(padded(SMALL_BODY_BYTES + 1, fields)).stream, headers)).status).toBe(413);
    }
  });

  it("stops reading a body that doesn't say its size at the limit", async () => {
    h = await apiHarness();
    const { stream, pulled } = chunked(padded(2_000_000, { password: TEST_PASSWORD }));
    expect((await post("/api/session", stream)).status).toBe(413);
    expect(pulled.bytes).toBeLessThanOrEqual(SMALL_BODY_BYTES + 2 * 4096);
  });

  it("doesn't read at all for someone who has to sign in first", async () => {
    h = await apiHarness();
    const { stream, pulled } = chunked(padded(2_000_000, { name: "team" }));
    expect((await post("/api/groups", stream)).status).toBe(401);
    expect(pulled.bytes).toBe(0);
  });

  it("takes 1 MB on other routes from someone signed in", async () => {
    h = await apiHarness();
    const headers = await signIn();
    expect((await post("/api/groups", padded(BODY_BYTES, { name: "a" }), headers)).status).toBe(200);
    expect((await post("/api/groups", padded(BODY_BYTES + 1, { name: "b" }), headers)).status).toBe(413);
    expect((await post("/api/groups", chunked(padded(BODY_BYTES, { name: "c" })).stream, headers)).status).toBe(200);
    expect((await post("/api/groups", chunked(padded(BODY_BYTES + 1, { name: "d" })).stream, headers)).status).toBe(413);
    // The machine's owner on the local socket too.
    expect((await post("/api/groups", padded(BODY_BYTES + 1, { name: "e" }), {}, LOCAL_ENV)).status).toBe(413);
  });

  it("takes a big run input, up to 10 MB", async () => {
    h = await apiHarness();
    const file = join(h.dir, "upload-listing.ts");
    await writeFile(file, "// read by the pretend run process");
    h.runProcesses.infos.set(file, sampleInfo("upload-listing"));
    await h.client.call("automations.add", { body: { path: file } });
    await h.client.call("groups.create", { body: { name: "team" } });
    await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
    const input = { rows: Array.from({ length: 4000 }, (_, i) => ({ i, text: "x".repeat(1000) })) };
    const run = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input } });
    expect((await h.client.call("runs.get", { params: { id: run.id } })).input).toEqual(input);
    const body = { automation: "upload-listing", profile: "acct-a" };
    expect((await post("/api/runs", padded(RUN_INPUT_BODY_BYTES, body), {}, LOCAL_ENV)).status).toBe(200);
    expect((await post("/api/runs", padded(RUN_INPUT_BODY_BYTES + 1, body), {}, LOCAL_ENV)).status).toBe(413);
  });

  it("refuses passwords over 1024 characters", async () => {
    h = await apiHarness();
    const long = "p".repeat(1025);
    for (const [path, body] of [
      ["/api/session", { password: long }],
      ["/api/tokens", { name: "cli", password: long }],
    ] as const)
      expect((await post(path, JSON.stringify(body))).status).toBe(400);
    await expect(h.auth.setPassword(long)).rejects.toThrow(/at most 1024/);
    await h.auth.setPassword(long.slice(1));
    expect((await post("/api/session", JSON.stringify({ password: long.slice(1) }))).status).toBe(200);
  });

  it("answers 413 over a real connection while the body is still coming, and takes only so much more", async () => {
    h = await apiHarness();
    const app = h.app;
    const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const s = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, () => resolve(s));
    });
    try {
      const { port } = server.address() as AddressInfo;
      let sent = 0;
      const status = await new Promise<number>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, method: "POST", path: "/api/session" });
        let answered = 0;
        req.on("response", (res) => {
          answered = res.statusCode ?? 0;
          res.resume();
        });
        // The server gives up on the rest and closes; a body this size would otherwise take gigabytes.
        req.on("close", () => (answered ? resolve(answered) : reject(new Error("closed without an answer"))));
        req.on("error", () => {});
        const piece = Buffer.alloc(64 * 1024, 32);
        const more = () => {
          while (!req.destroyed && sent < 1024 * 1024 * 1024) {
            sent += piece.length;
            if (!req.write(piece)) return void req.once("drain", more);
          }
          req.end();
        };
        more();
      });
      expect(status).toBe(413);
      expect(sent).toBeLessThan(256 * 1024 * 1024);
    } finally {
      server.close();
    }
  }, 30_000);
});
