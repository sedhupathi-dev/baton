import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { procTable } from "./process-table.ts";

let dir: string;
let children: ChildProcess[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "baton-proctable-"));
  children = [];
});

afterEach(async () => {
  for (const child of children) child.kill("SIGKILL");
  await rm(dir, { recursive: true, force: true });
});

describe("procTable", () => {
  it("reads pids, argv with spaces and an empty argument, cmdline, cwd, and startedAt for live and exited processes", async () => {
    const args = ["-e", "setInterval(() => {}, 1000)", "--", "with spaces", "", "last"];
    const child = spawn(process.execPath, args, { cwd: dir, stdio: "ignore" });
    children.push(child);
    const pid = child.pid;
    if (pid === undefined) throw new Error("child has no pid");
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));

    await expect.poll(() => procTable.argv(pid)).toEqual([process.execPath, ...args]);

    expect(await procTable.pids()).toContain(pid);
    expect(await procTable.cmdline(pid)).toContain("with spaces\0\0last\0");
    expect(await procTable.cwd(pid)).toBe(await realpath(dir));
    const started = await procTable.startedAt(pid);
    expect(started).toMatch(/^\d+$/);

    child.kill("SIGKILL");
    await exited;

    expect(await procTable.startedAt(pid)).toBeUndefined();
    expect(await procTable.cmdline(pid)).toBe("");
    expect(await procTable.argv(pid)).toEqual([]);
    expect(await procTable.cwd(pid)).toBeNull();
  });

  it("treats a zombie process as exited in startedAt", async () => {
    // `exec sleep 30` replaces the shell without reaping its child, so once the child exits it stays a zombie.
    const parent = spawn("sh", ["-c", "sleep 0.05 & echo $!; exec sleep 30"], { stdio: ["ignore", "pipe", "ignore"] });
    children.push(parent);
    const zombiePid = await new Promise<number>((resolve, reject) => {
      let out = "";
      parent.stdout?.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        const line = out.split("\n")[0]?.trim();
        if (line && /^\d+$/.test(line)) resolve(Number(line));
      });
      parent.once("error", reject);
      parent.once("exit", () => reject(new Error("parent exited before reporting zombie pid")));
    });

    await expect.poll(() => procTable.startedAt(zombiePid)).toBeUndefined();
    expect(await procTable.pids()).toContain(zombiePid);
  });
});
