import dgram from "node:dgram";
import dns, { lookup } from "node:dns";
import { Resolver, resolve4 } from "node:dns/promises";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertStayedHere, takeAttempts } from "./outside-guard.ts";

// Only reserved names and addresses, so that nothing is reached even if the guard is broken.
const NAME = "somewhere.invalid";
const ADDRESS = "192.0.2.1";
const REFUSED = /Tests stay on this machine/;

const failed = (emitter: NodeJS.EventEmitter) => once(emitter, "error").then(([e]) => (e as Error).message);

describe("tests stay on this machine", () => {
  it.each([NAME, ADDRESS, "2001:db8::1"])("refuses every way of connecting to %s", async (host) => {
    const url = host.includes(":") ? `[${host}]` : host;
    await expect(fetch(`http://${url}/`)).rejects.toMatchObject({ cause: { message: expect.stringMatching(REFUSED) } });
    expect(await failed(http.get({ host, port: 80 }))).toMatch(REFUSED);
    expect(await failed(https.request({ host, port: 443 }).end())).toMatch(REFUSED);
    expect(await failed(net.connect(25, host))).toMatch(REFUSED);
    expect(await failed(tls.connect({ host, port: 465 }))).toMatch(REFUSED);
    expect(await failed(new net.Socket().connect({ host, port: 587 }))).toMatch(REFUSED);
    expect(takeAttempts()).toHaveLength(6);
  });

  it("refuses name look-ups", async () => {
    await expect(promisify(lookup)(NAME)).rejects.toThrow(REFUSED);
    await expect(dns.promises.lookup(NAME)).rejects.toThrow(REFUSED);
    await expect(resolve4(NAME)).rejects.toThrow(REFUSED);
    await expect(new Resolver().resolve4(NAME)).rejects.toThrow(REFUSED);
    await expect(promisify(dns.resolveMx)(NAME)).rejects.toThrow(REFUSED);
    await expect(promisify(dns.reverse)(ADDRESS)).rejects.toThrow(REFUSED);
    expect(takeAttempts()).toHaveLength(6);
  });

  it.each([NAME, ADDRESS])("refuses datagrams to %s", async (host) => {
    const socket = dgram.createSocket("udp4");
    const tried = (go: (done: (e: Error | null) => void) => void) => new Promise<string>((r) => go((e) => r(e?.message ?? "sent")));
    expect(await tried((done) => socket.send("x", 53, host, done))).toMatch(REFUSED);
    expect(await tried((done) => socket.send(Buffer.from("xy"), 0, 1, 53, host, done))).toMatch(REFUSED);
    expect(await tried((done) => socket.connect(53, host, done as () => void))).toMatch(REFUSED);
    socket.close();
    expect(takeAttempts()).toHaveLength(3);
  });

  it("lets datagrams to this machine through", async () => {
    const receiver = dgram.createSocket("udp4");
    await new Promise<void>((r) => receiver.bind(0, "127.0.0.1", r));
    const got = once(receiver, "message");
    const socket = dgram.createSocket("udp4");
    socket.send("hello", receiver.address().port, "127.0.0.1");
    expect(String((await got)[0])).toBe("hello");
    socket.close();
    receiver.close();
    expect(takeAttempts()).toEqual([]);
  });

  it("fails a test whose code swallowed the refusal", async () => {
    await fetch(`http://${NAME}/`).catch(() => {});
    expect(assertStayedHere).toThrow(`A test tried to leave this machine: a connection to ${NAME}`);
    expect(assertStayedHere).not.toThrow();
  });

  describe("and lets through", () => {
    const server = http.createServer((_req, res) => res.end("ok"));
    let port = 0;
    beforeAll(async () => {
      await new Promise<void>((r) => server.listen(0, "0.0.0.0", r));
      port = (server.address() as net.AddressInfo).port;
    });
    afterAll(() => {
      server.close();
    });

    it("loopback and this machine's own addresses", async () => {
      const own = Object.values(networkInterfaces())
        .flatMap((list) => list ?? [])
        .filter((i) => i.family === "IPv4")
        .map((i) => i.address);
      for (const host of ["127.0.0.1", "localhost", ...own]) expect(await (await fetch(`http://${host}:${port}/`)).text(), host).toBe("ok");
      expect((await dns.promises.lookup("localhost")).address).toMatch(/^(127\.|::1)/);
      // As `util.promisify` gives it without the guard.
      expect(await promisify(lookup)("127.0.0.1")).toEqual({ address: "127.0.0.1", family: 4 });
      expect(takeAttempts()).toEqual([]);
    });

    it("socket files", async () => {
      const dir = await mkdtemp(join(tmpdir(), "baton-guard-"));
      const path = join(dir, "s");
      const local = net.createServer((s) => s.end());
      await new Promise<void>((r) => local.listen(path, r));
      const socket = net.connect(path);
      await once(socket, "connect");
      socket.destroy();
      local.close();
      await rm(dir, { recursive: true, force: true });
      expect(takeAttempts()).toEqual([]);
    });
  });
});
