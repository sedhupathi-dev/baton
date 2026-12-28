import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localClient } from "@baton/shared/socket";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freePort } from "../net.ts";
import { runServerCommand, type ServerCommandIo } from "./index.ts";

let home: string;
let out: string[];
let err: string[];
let answers: string[];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "baton-commands-"));
  out = [];
  err = [];
  answers = [];
});
afterEach(() => rm(home, { recursive: true, force: true }));

const prompter = {
  ask: async (_q: string, fallback?: string) => answers.shift() || fallback || "",
  askHidden: async () => answers.shift() ?? "",
};
const command = (argv: string[], until?: Promise<void>) =>
  runServerCommand(argv, { out: (l) => out.push(l), err: (l) => err.push(l), prompter, env: {}, ...(until ? { until } : {}) });
const config = async () => JSON.parse(await readFile(join(home, "server.json"), "utf8")) as unknown;

describe("help", () => {
  it.each(["serve", "init"])("baton %s --help says how to use it, and does nothing else", async (name) => {
    for (const flag of ["--help", "-h"]) {
      out = [];
      expect(await command([name, "--home", home, flag])).toBe(0);
      expect(out.join("\n")).toContain(`usage: baton ${name} [options]`);
    }
    expect(err).toEqual([]);
    expect(existsSync(join(home, "server.json"))).toBe(false);
  });
  it.each(["serve", "init"])("baton %s shows it for an option that doesn't exist, too", async (name) => {
    expect(await command([name, "--home", home, "--colour"])).toBe(2);
    expect(err.join("\n")).toMatch(/--colour[\s\S]*usage: baton/);
  });
});

describe("baton init", () => {
  it("asks for the address, port and password, and saves them", async () => {
    answers = ["0.0.0.0", "4800", "a long password", "a long password"];
    expect(await command(["init", "--home", home])).toBe(0);
    expect(await config()).toEqual({ host: "0.0.0.0", port: 4800 });
    expect(out.join("\n")).toMatch(/web UI on http:\/\/0\.0\.0\.0:4800 \(sign in with the admin password\)/);
  });
  it("changes nothing when the two passwords differ", async () => {
    answers = ["", "", "a long password", "another password"];
    expect(await command(["init", "--home", home])).toBe(1);
    expect(err.join("\n")).toMatch(/don't match/);
    expect(existsSync(join(home, "server.json"))).toBe(false);
  });
  it("keeps the password when run again, and says when only this machine can reach it", async () => {
    answers = ["", "", "a long password", "a long password"];
    await command(["init", "--home", home]);
    out = [];
    expect(await command(["init", "--home", home, "--yes", "--keep-password", "--port", "4701"])).toBe(0);
    expect(await config()).toEqual({ host: "127.0.0.1", port: 4701 });
    expect(out.join("\n")).toMatch(/Only this machine can reach it/);
    expect(out.join("\n")).not.toMatch(/sign in with the admin password/);
  });
  it("needs a password the first time, a real port, and a known command", async () => {
    expect(await command(["init", "--home", home, "--yes"])).toBe(1);
    expect(err.join("\n")).toMatch(/admin password is needed/);
    expect(await command(["init", "--home", home, "--yes", "--port", "99999"])).toBe(1);
    expect(err.join("\n")).toMatch(/port number/);
    expect(await command(["launch"])).toBe(2);
  });
});

describe("baton serve", () => {
  it("serves on the saved address and the local socket until stopped", async () => {
    answers = ["", "", "a long password", "a long password"];
    await command(["init", "--home", home]);
    const port = await freePort();
    let stop = () => {};
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
    });
    const serving = command(["serve", "--home", home, "--port", String(port)], stopped);
    const api = localClient(join(home, "baton.sock"));
    await expect
      .poll(
        () =>
          api
            .call("status")
            .then((s) => s.version)
            .catch(() => null),
        { timeout: 10_000 },
      )
      .toEqual(expect.any(String));
    expect((await fetch(`http://127.0.0.1:${port}/api/groups`)).status).toBe(401);
    stop();
    expect(await serving).toBe(0);
    expect(err.join("\n")).toMatch(/stopping; open browsers keep running/);
  });
  it("warns when init hasn't been run", async () => {
    const stopped = Promise.resolve();
    expect(await command(["serve", "--home", home, "--port", String(await freePort())], stopped)).toBe(0);
    expect(err.join("\n")).toMatch(/run `baton init`/);
  });

  const serveWith = (argv: string[], overrides: Partial<ServerCommandIo>) =>
    runServerCommand(argv, {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      prompter,
      env: { DISPLAY: ":0", DESKTOP_MARKER: "user-desktop" },
      interactive: true,
      platform: "linux",
      inContainer: false,
      ...overrides,
    });

  it("opens the web UI once with the right address after listening on a desktop", async () => {
    const port = await freePort();
    let stop = () => {};
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
    });
    const calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv; statusWhenCalled: Promise<number> }> = [];
    const serving = serveWith(["serve", "--home", home, "--host", "0.0.0.0", "--port", String(port)], {
      until: stopped,
      openUi: (file, args, { env }) => {
        // Verify the server is already listening when the opener is invoked.
        const statusWhenCalled = fetch(`${args[0]}/api/groups`).then((r) => r.status);
        calls.push({ file, args, env, statusWhenCalled });
      },
    });
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(1);
    expect(calls[0]?.file).toBe("xdg-open");
    expect(calls[0]?.args).toEqual([`http://127.0.0.1:${port}`]);
    expect(calls[0]?.env.DESKTOP_MARKER).toBe("user-desktop");
    expect(await calls[0]?.statusWhenCalled).toBe(401);
    stop();
    expect(await serving).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it("does not open the web UI when --no-open is passed", async () => {
    const calls: string[] = [];
    const code = await serveWith(["serve", "--home", home, "--port", String(await freePort()), "--no-open"], {
      until: Promise.resolve(),
      openUi: (file) => calls.push(file),
    });
    expect(code).toBe(0);
    expect(calls).toEqual([]);
  });

  it("keeps serving and prints the URL when the starter fails", async () => {
    const port = await freePort();
    let stop = () => {};
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
    });
    const serving = serveWith(["serve", "--home", home, "--port", String(port)], {
      until: stopped,
      openUi: (_file, _args, { onError }) => {
        onError("spawn xdg-open ENOENT");
      },
    });
    await expect
      .poll(
        () =>
          fetch(`http://127.0.0.1:${port}/api/groups`)
            .then((r) => r.status)
            .catch(() => null),
        { timeout: 30_000 },
      )
      .toBe(401);
    // The server answers before the address is printed.
    await expect.poll(() => err.join("\n"), { timeout: 30_000 }).toContain(`http://127.0.0.1:${port}`);
    stop();
    expect(await serving).toBe(0);
  }, 90_000);

  it("keeps serving when the starter throws synchronously", async () => {
    const port = await freePort();
    let stop = () => {};
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
    });
    const serving = serveWith(["serve", "--home", home, "--port", String(port)], {
      until: stopped,
      openUi: () => {
        throw new Error("boom");
      },
    });
    await expect
      .poll(
        () =>
          fetch(`http://127.0.0.1:${port}/api/groups`)
            .then((r) => r.status)
            .catch(() => null),
        { timeout: 30_000 },
      )
      .toBe(401);
    // The server answers before the address is printed.
    await expect.poll(() => err.join("\n"), { timeout: 30_000 }).toContain(`http://127.0.0.1:${port}`);
    stop();
    expect(await serving).toBe(0);
  }, 90_000);

  it("prints one line when --open is passed without a desktop", async () => {
    const port = await freePort();
    const calls: string[] = [];
    const code = await serveWith(["serve", "--home", home, "--port", String(port), "--open"], {
      env: {},
      until: Promise.resolve(),
      openUi: (file) => calls.push(file),
    });
    expect(code).toBe(0);
    expect(calls).toEqual([]);
    expect(err.filter((l) => l.includes("cannot open the web UI"))).toHaveLength(1);
    expect(err.join("\n")).toContain(`http://127.0.0.1:${port}`);
  });

  it("closes open browsers on stop only when --close-browsers-on-stop or BATON_CLOSE_BROWSERS_ON_STOP is enabled", async () => {
    const port1 = await freePort();
    expect(
      await serveWith(["serve", "--home", home, "--port", String(port1), "--close-browsers-on-stop"], {
        env: {},
        until: Promise.resolve(),
      }),
    ).toBe(0);
    expect(err.join("\n")).toMatch(/stopping; closing open browsers/);

    err = [];
    const port2 = await freePort();
    expect(
      await serveWith(["serve", "--home", home, "--port", String(port2)], {
        env: { BATON_CLOSE_BROWSERS_ON_STOP: "1" },
        until: Promise.resolve(),
      }),
    ).toBe(0);
    expect(err.join("\n")).toMatch(/stopping; closing open browsers/);

    err = [];
    const port3 = await freePort();
    expect(
      await serveWith(["serve", "--home", home, "--port", String(port3), "--no-close-browsers-on-stop"], {
        env: { BATON_CLOSE_BROWSERS_ON_STOP: "1" },
        until: Promise.resolve(),
      }),
    ).toBe(0);
    expect(err.join("\n")).toMatch(/stopping; open browsers keep running/);
  });
});
