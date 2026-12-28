import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@baton/shared";
import { socketFetch } from "@baton/shared/socket";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startServer } from "../app.ts";
import type { Platform } from "./platform.ts";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "baton-platform-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("startServer platform option", () => {
  it("uses the platform it was given, and lets display override platform.display", async () => {
    const called: string[] = [];
    const customSocket = join(home, "custom.sock");
    const platform: Platform = {
      table: {
        pids: async () => [],
        cmdline: async () => "",
        argv: async () => [],
        cwd: async () => null,
        startedAt: async () => undefined,
      },
      processes: () => {
        called.push("processes");
        return {
          isAlive: async () => false,
          isOurBrowser: async () => false,
          proxyOf: async () => null,
          listOurBrowsers: async () => {
            called.push("listOurBrowsers");
            return [];
          },
          killGroup: async () => {},
        };
      },
      display: () => {
        called.push("platform.display");
        return { ensure: async () => ({ kind: "xvfb", display: 10 }) };
      },
      displayInfo: () => {
        called.push("displayInfo");
        return { auto: "xvfb", available: { xvfb: true, window: false, headless: true } };
      },
      machine: () => {
        called.push("machine");
        return async () => ({
          cpus: 2,
          load1: 0.1,
          load5: 0.2,
          load15: 0.3,
          cpuPercent: 7,
          memoryTotalMb: 4096,
          memoryAvailableMb: 2048,
        });
      },
      shell: (command) => {
        called.push(`shell:${command}`);
        return { file: process.execPath, args: ["-e", ""] };
      },
      localAddress: () => {
        called.push("localAddress");
        return customSocket;
      },
    };

    const server = await startServer({
      home,
      host: "127.0.0.1",
      port: 0,
      platform,
      display: { ensure: async () => ({ kind: "xvfb", display: 99 }) },
    });
    try {
      expect(existsSync(customSocket)).toBe(true);
      expect(called).toContain("processes");
      expect(called).toContain("listOurBrowsers");
      expect(called).toContain("machine");
      expect(called).toContain("localAddress");
      expect(called).not.toContain("platform.display");

      const client = createClient({ url: "http://baton", fetch: socketFetch(customSocket) });
      const status = await client.call("status", {});
      expect(status.machine).toMatchObject({ cpus: 2, cpuPercent: 7 });
      expect(status.display).toEqual({ auto: "xvfb", available: { xvfb: true, window: false, headless: true } });
      expect(called).toContain("displayInfo");
    } finally {
      await server.stop();
    }
  });
});
