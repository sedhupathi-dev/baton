import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

export type UiOpenerCommand = { file: string; args: string[] };

export type UiOpenerOptions = {
  flag: boolean | undefined; // --open → true, --no-open → false
  env: NodeJS.ProcessEnv;
  interactive: boolean; // stdin and stderr are terminals
  platform: NodeJS.Platform;
  inContainer: boolean; // /.dockerenv or /run/.containerenv exists
};

export type UiStarter = (file: string, args: string[], options: { env: NodeJS.ProcessEnv; onError: (reason: string) => void }) => void;

/** Whether starting baton should open the web UI, and with which program; null = don't. */
export function uiOpener(o: UiOpenerOptions): UiOpenerCommand | null {
  if (o.flag === false) return null;
  if (o.platform !== "linux") return null;
  const hasDesktop = Boolean(o.env.DISPLAY || o.env.WAYLAND_DISPLAY);
  if (!hasDesktop) return null;
  if (o.flag === true) return { file: "xdg-open", args: [] };
  if (o.env.BATON_OPEN === "0") return null;
  // A service has no terminal. INVOCATION_ID can't tell: a desktop's terminal may itself run as a systemd user service.
  if (!o.interactive) return null;
  if (o.env.SSH_CONNECTION || o.env.SSH_TTY) return null;
  if (o.env.CI) return null;
  if (o.inContainer) return null;
  return { file: "xdg-open", args: [] };
}

/** The browser-openable URL for the address the server listens on. */
export function uiUrl(host: string, port: number): string {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const target = bare === "0.0.0.0" || bare === "::" ? "127.0.0.1" : bare.includes(":") ? `[${bare}]` : bare;
  return `http://${target}:${port}`;
}

/** True when running inside a Docker or Podman container. */
export function isInContainer(exists: (path: string) => boolean = existsSync): boolean {
  return exists("/.dockerenv") || exists("/run/.containerenv");
}

/** Starts the opener detached, with no output and without a shell. */
export const spawnUiOpener: UiStarter = (file, args, { env, onError }) => {
  const child = spawn(file, args, {
    detached: true,
    stdio: "ignore",
    shell: false,
    env,
  });
  child.once("error", (err) => {
    onError(err.message);
  });
  child.once("exit", (code) => {
    if (code !== null && code !== 0) onError(`${file} exited with code ${code}`);
  });
  child.unref();
};
