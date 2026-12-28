import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { freePort, waitFor } from "../net.ts";
import type { Screen } from "./display.ts";
import { killQuietly, xvfbEnv } from "./xvfb.ts";

export type ChromeLaunch = {
  executable: string;
  userDataDir: string;
  /** Where the browser draws. */
  screen: Screen;
  /** `width,height` of the window. */
  windowSize?: string;
  windowPosition?: string;
  url?: string;
  extraArgs?: readonly string[];
};

export type RunningChrome = { pid: number; port: number; stop: () => void };

/** Chrome flags and environment that depend on where the browser draws. */
export function screenLaunch(screen: Screen, baseEnv: NodeJS.ProcessEnv = process.env): { args: string[]; env: NodeJS.ProcessEnv } {
  switch (screen.kind) {
    case "xvfb":
      return { args: ["--ozone-platform=x11"], env: xvfbEnv(screen.display, baseEnv) };
    case "window":
      return {
        args: ["--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"],
        env: { ...baseEnv },
      };
    case "headless":
      return { args: ["--headless=new"], env: { ...baseEnv } };
  }
}

/**
 * Chrome's command line. It's a normal Chrome window that scripts and people take turns using, so `--enable-automation`,
 * `--headless` and a user-agent override are deliberately missing. The debugging port only listens on 127.0.0.1.
 */
export function chromeArgs(o: Omit<ChromeLaunch, "executable"> & { port: number }): string[] {
  return [
    `--user-data-dir=${o.userDataDir}`,
    `--remote-debugging-port=${o.port}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-crash-restore-bubble",
    ...screenLaunch(o.screen).args,
    `--window-size=${o.windowSize ?? "1920,1080"}`,
    `--window-position=${o.windowPosition ?? "0,0"}`,
    ...(o.extraArgs ?? []),
    o.url ?? "about:blank",
  ];
}

/** Answers once the debugging port accepts connections; returns the browser's WebSocket URL. */
export async function waitForCdp(port: number, timeoutMs = 15_000): Promise<string> {
  return waitFor(
    `the browser's debugging port ${port}`,
    async () => {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (!res.ok) return undefined;
      const body = (await res.json()) as { webSocketDebuggerUrl?: string };
      return body.webSocketDebuggerUrl;
    },
    { timeoutMs },
  );
}

/**
 * Starts Chrome detached on an Xvfb display: it keeps running when this process exits, so a restarted server can
 * reattach to it over the debugging port.
 */
export async function launchChrome(o: ChromeLaunch): Promise<RunningChrome> {
  await mkdir(o.userDataDir, { recursive: true });
  const port = await freePort();
  const { env } = screenLaunch(o.screen);
  const child = spawn(o.executable, chromeArgs({ ...o, port }), { detached: true, stdio: "ignore", env });
  const failed = new Promise<never>((_, reject) => {
    child.once("error", (e) => reject(new Error(`could not start ${o.executable}: ${e.message}`)));
    child.once("exit", (code) => reject(new Error(`${o.executable} exited with code ${code} during startup`)));
  });
  child.unref();
  try {
    await Promise.race([waitForCdp(port), failed]);
  } finally {
    // Only startup failures matter here; a later exit is the browser manager's business.
    failed.catch(() => {});
    child.removeAllListeners();
    child.on("error", () => {}); // an "error" with no listener would throw
  }
  const pid = child.pid;
  if (pid === undefined) throw new Error(`${o.executable} has no process id`);
  return { pid, port, stop: () => killQuietly(pid) };
}
