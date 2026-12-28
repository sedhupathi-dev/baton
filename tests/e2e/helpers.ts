import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { findChrome, startXvfb } from "@baton/server";

/** Why the real-browser tests can't run here, or null when they can. */
export function missingPrerequisite(): string | null {
  try {
    findChrome({ configured: process.env.BATON_CHROME });
  } catch (e) {
    return (e as Error).message;
  }
  try {
    execFileSync("sh", ["-c", "command -v Xvfb"], { stdio: "ignore" });
  } catch {
    return "Xvfb is not installed";
  }
  return null;
}

/** A virtual display owned by one test file: handed to the server, stopped by the test. */
export async function testDisplay() {
  const xvfb = await startXvfb();
  return { display: { ensure: async () => ({ kind: "xvfb" as const, display: xvfb.display }) }, stop: () => xvfb.stop() };
}

/** Stops the server's watchdog (it outlives the server, by design). */
export async function stopWatchdog(home: string) {
  const pid = Number(await readFile(join(home, "watchdog.pid"), "utf8").catch(() => "0"));
  if (pid > 0) {
    try {
      process.kill(pid);
    } catch {
      // already gone
    }
  }
}
