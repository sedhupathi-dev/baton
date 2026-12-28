import { spawn } from "node:child_process";
import type { Readable } from "node:stream";

/** X displays are sockets in this folder: display :99 is X99. */
const X11_DIR = "/tmp/.X11-unix";
export const displaySocket = (display: number) => `${X11_DIR}/X${display}`;

export type XvfbOptions = {
  bin?: string;
  /** `WIDTHxHEIGHTxDEPTH` of the virtual screen. */
  screen?: string;
  timeoutMs?: number;
};

export type Xvfb = { display: number; pid: number; stop: () => void };

/** The Xvfb program isn't there (any other failure to start is a plain error). */
export class XvfbMissingError extends Error {}

/** Xvfb picks a free display itself and writes its number to file descriptor 3 (no race with other starters). */
export const xvfbArgs = (screen = "1920x1080x24") => ["-displayfd", "3", "-screen", "0", screen, "-nolisten", "tcp"];

/**
 * Environment for a program that must draw on the Xvfb display. On a Wayland desktop Chromium prefers Wayland over
 * DISPLAY and would open on the real screen, so the Wayland variables are removed.
 */
export function xvfbEnv(display: number, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { WAYLAND_DISPLAY: _wayland, ...env } = base;
  if (env.XDG_SESSION_TYPE === "wayland") env.XDG_SESSION_TYPE = "x11";
  return { ...env, DISPLAY: `:${display}` };
}

/** Reads the display number Xvfb reports once it's ready. */
function readDisplayNumber(stream: Readable, timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => reject(new Error(`Xvfb didn't report a display within ${timeoutMs} ms`)), timeoutMs);
    stream.on("data", (chunk: Buffer) => {
      text += chunk.toString();
      const m = text.match(/^(\d+)\n/);
      if (m?.[1]) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    stream.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

/** Starts Xvfb on a display it picks. It runs detached, so it outlives this process. */
export async function startXvfb({ bin = "Xvfb", screen, timeoutMs = 15_000 }: XvfbOptions = {}): Promise<Xvfb> {
  const child = spawn(bin, xvfbArgs(screen), { detached: true, stdio: ["ignore", "ignore", "ignore", "pipe"] });
  const failed = new Promise<never>((_, reject) => {
    child.once("error", (e: NodeJS.ErrnoException) =>
      reject(
        e.code === "ENOENT"
          ? new XvfbMissingError(
              `could not start ${bin}: not found on PATH. Install Xvfb (e.g. \`sudo apt install xvfb\` or your distribution's package)`,
            )
          : new Error(`could not start ${bin}: ${e.message}`),
      ),
    );
    child.once("exit", (code) => reject(new Error(`${bin} exited with code ${code} before its display was ready`)));
  });
  const fd = child.stdio[3];
  if (!fd || !("on" in fd)) throw new Error("Xvfb has no display pipe");
  let display: number;
  try {
    display = await Promise.race([readDisplayNumber(fd as Readable, timeoutMs), failed]);
  } finally {
    failed.catch(() => {});
    child.removeAllListeners();
    child.on("error", () => {}); // an "error" with no listener would throw
    (fd as Readable).destroy();
    child.unref();
  }
  const pid = child.pid;
  if (pid === undefined) throw new Error(`${bin} has no process id`);
  return { display, pid, stop: () => killQuietly(pid) };
}

export function killQuietly(pid: number, signal: NodeJS.Signals = "SIGTERM") {
  try {
    process.kill(pid, signal);
  } catch {
    // already gone
  }
}
