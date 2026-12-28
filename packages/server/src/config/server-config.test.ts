import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runInit } from "../init.ts";
import { readServerConfig } from "./server-config.ts";

let home: string;
let file: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "baton-config-"));
  file = join(home, "server.json");
});
afterEach(() => rm(home, { recursive: true, force: true }));

const read = async (config: object) => {
  await writeFile(file, JSON.stringify(config));
  return readServerConfig(file);
};

describe("server.json", () => {
  it("reads proxies and the public address, kept as an origin", async () => {
    const config = await read({ trustedProxies: ["127.0.0.1", "10.0.0.0/8", "fd00::/8"], publicUrl: "https://Baton.example.com:443/" });
    expect(config).toMatchObject({ trustedProxies: ["127.0.0.1", "10.0.0.0/8", "fd00::/8"], publicUrl: "https://baton.example.com" });
  });

  it.each([
    { trustedProxies: ["proxy.example.com"] },
    { trustedProxies: ["10.0.0.0/40"] },
    { publicUrl: "baton.example.com" },
    { publicUrl: "ftp://baton.example.com" },
    { publicUrl: "https://baton.example.com/baton" },
    { publicUrl: "https://user@baton.example.com" },
  ])("refuses %j", async (config) => {
    await expect(read(config)).rejects.toThrow(/not a valid baton server config/);
  });

  it("keeps them when `baton init` runs again, and doesn't add them by itself", async () => {
    await runInit({ home, password: "a long password" });
    expect(Object.keys(JSON.parse(await readFile(file, "utf8")))).toEqual(["host", "port"]);
    await writeFile(
      file,
      JSON.stringify({ host: "127.0.0.1", port: 4700, trustedProxies: ["127.0.0.1"], publicUrl: "https://a.example.com" }),
    );
    await runInit({ home, port: 4800 });
    expect(await readServerConfig(file)).toEqual({
      host: "127.0.0.1",
      port: 4800,
      trustedProxies: ["127.0.0.1"],
      publicUrl: "https://a.example.com",
    });
  });
});
