import { launchChrome } from "./chrome.ts";
import type { Screen } from "./display.ts";
import { findChrome } from "./executable.ts";

export type LaunchRequest = {
  executable: string | null;
  profileDir: string;
  windowSize: string;
  screen: Screen;
  extraArgs?: readonly string[] | undefined;
};
export type Launcher = { launch: (r: LaunchRequest) => Promise<{ pid: number; port: number }> };

export const chromeLauncher: Launcher = {
  async launch({ executable, profileDir, windowSize, screen, extraArgs }) {
    const chrome = await launchChrome({
      executable: findChrome({ configured: executable ?? undefined }),
      userDataDir: profileDir,
      screen,
      windowSize,
      ...(extraArgs ? { extraArgs } : {}),
    });
    return { pid: chrome.pid, port: chrome.port };
  },
};

/** True when the browser's debugging port answers within 3 s. */
export async function pingBrowser(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Asks Chrome to close itself through its debugging protocol, as quitting from the menu would: it writes cookies
 * and session data first. Signals to the whole process group can stop the helper that saves cookies before it does.
 * Resolves true when Chrome accepted the request.
 */
export async function closeBrowserCleanly(port: number, timeoutMs = 5000): Promise<boolean> {
  let wsUrl: string | undefined;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    wsUrl = ((await res.json()) as { webSocketDebuggerUrl?: string }).webSocketDebuggerUrl;
  } catch {
    return false;
  }
  if (!wsUrl) return false;
  const url = wsUrl;
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.close();
      resolve(false);
    }, timeoutMs);
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      resolve(ok);
    };
    ws.addEventListener("open", () => ws.send(JSON.stringify({ id: 1, method: "Browser.close" })));
    ws.addEventListener("message", () => finish(true));
    // Chrome may drop the connection while closing instead of answering; that also means it's closing.
    ws.addEventListener("close", () => finish(true));
    ws.addEventListener("error", () => finish(false));
  });
}
