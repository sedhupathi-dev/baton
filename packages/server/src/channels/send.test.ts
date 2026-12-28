import { afterEach, describe, expect, it } from "vitest";
import { type WebServer, webServer } from "../testing/web-server.ts";
import { sender } from "./send.ts";
import { testMessage } from "./text.ts";

const SLACK = "https://hooks.slack.com/services/T000/B000/abcdefghijklmnopqrstuvwx";
const never = new AbortController().signal;
let server: WebServer;
afterEach(async () => {
  await server.close();
});

describe("sending to a webhook", () => {
  it("posts JSON to the address", async () => {
    server = await webServer();
    await sender({ fetch: server.fetch })({ kind: "slack", webhook: SLACK }, testMessage("team"), never);
    expect(server.requests[0]).toMatchObject({ path: "/services/T000/B000/abcdefghijklmnopqrstuvwx" });
    expect(JSON.parse(server.requests[0]?.body ?? "")).toMatchObject({ text: "Test message from Baton (channel team)" });
  });

  it("doesn't follow a redirect", async () => {
    server = await webServer((res, got) => {
      if (got.path.startsWith("/services/")) res.writeHead(307, { location: `${server.url}/elsewhere` }).end();
      else res.writeHead(200).end();
    });
    const send = sender({ fetch: server.fetch });
    await expect(send({ kind: "slack", webhook: SLACK }, testMessage("team"), never)).rejects.toThrow("redirect (307)");
    expect(server.requests.map((r) => r.path)).toEqual(["/services/T000/B000/abcdefghijklmnopqrstuvwx"]);
  });

  it.each([404, 500])("says when the service answers %i, without the address", async (status) => {
    server = await webServer((res) => res.writeHead(status).end("no such hook abcdefghijklmnopqrstuvwx"));
    const send = sender({ fetch: server.fetch });
    await expect(send({ kind: "slack", webhook: SLACK }, testMessage("team"), never)).rejects.toThrow(
      new RegExp(`^Slack answered ${status}$`),
    );
  });

  it("gives up on a service that hangs, and on being stopped", async () => {
    server = await webServer(() => {});
    const send = sender({ fetch: server.fetch }, 200);
    await expect(send({ kind: "slack", webhook: SLACK }, testMessage("team"), never)).rejects.toThrow("Slack didn't answer in time");
    const stop = new AbortController();
    const slow = sender({ fetch: server.fetch })({ kind: "slack", webhook: SLACK }, testMessage("team"), stop.signal);
    stop.abort();
    await expect(slow).rejects.toThrow("didn't answer in time");
  });

  it("refuses a host that isn't the service's before anything is sent", async () => {
    server = await webServer();
    const send = sender({ fetch: server.fetch });
    await expect(send({ kind: "slack", webhook: "https://app.example.com/services/x" }, testMessage("team"), never)).rejects.toThrow(
      "Slack incoming webhook",
    );
    expect(server.requests).toHaveLength(0);
  });

  it.each([
    ["7", 7000],
    ["0", 0],
    ["soon", undefined],
    ["-5", undefined],
    ["1.5", undefined],
    ["12345678", undefined],
    ["Wed, 21 Oct 2026 07:28:00 GMT", undefined],
  ])("reads a 429's Retry-After of %j strictly", async (header, wait) => {
    server = await webServer((res) => res.writeHead(429, { "retry-after": header }).end());
    const sending = sender({ fetch: server.fetch })({ kind: "slack", webhook: SLACK }, testMessage("team"), never);
    await expect(sending).rejects.toMatchObject({ message: "Slack answered 429", retryAfterMs: wait });
  });
});
