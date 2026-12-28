import { accessSync, constants, existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { ConcreteDisplayMode, DisplayInfo, DisplayMode } from "@baton/shared";
import { displaySocket, startXvfb, type Xvfb, XvfbMissingError } from "./xvfb.ts";

export type Screen = { kind: "xvfb"; display: number } | { kind: "window" } | { kind: "headless" };

/** Decides where a browser draws for a given display mode. Starts Xvfb only when needed. */
export type Display = { ensure: (mode?: DisplayMode, preferred?: number | null) => Promise<Screen> };

const defaultIsExecutable = (file: string) => {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export function hasOnPath(name: string, path = process.env.PATH ?? "", isExecutable = defaultIsExecutable): boolean {
  for (const dir of path.split(delimiter).filter(Boolean)) {
    if (isExecutable(join(dir, name))) return true;
  }
  return false;
}

export function hasDesktopDisplay(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());
}

export function resolveDisplayMode(mode: DisplayMode, auto: ConcreteDisplayMode): ConcreteDisplayMode {
  return mode === "auto" ? auto : mode;
}

export function linuxDisplayInfo({
  env = process.env,
  isExecutable = defaultIsExecutable,
}: {
  env?: NodeJS.ProcessEnv;
  isExecutable?: (file: string) => boolean;
} = {}): DisplayInfo {
  return {
    auto: "xvfb",
    available: {
      xvfb: hasOnPath("Xvfb", env.PATH ?? "", isExecutable),
      window: hasDesktopDisplay(env),
      headless: true,
    },
  };
}

export function linuxDisplay({
  start = () => startXvfb(),
  exists = existsSync,
  env = () => process.env,
}: {
  start?: () => Promise<Xvfb>;
  exists?: (path: string) => boolean;
  env?: () => NodeJS.ProcessEnv;
} = {}): Display {
  let current: number | null = null;
  let starting: Promise<Screen> | null = null;

  async function ensureXvfb(preferred?: number | null): Promise<Screen> {
    for (const d of [current, preferred ?? null]) {
      if (d !== null && exists(displaySocket(d))) {
        current = d;
        return { kind: "xvfb", display: d };
      }
    }
    // One start at a time, even when several browsers open together.
    starting ??= start()
      .then((x): Screen => {
        current = x.display;
        return { kind: "xvfb", display: x.display };
      })
      .catch((e: unknown) => {
        if (e instanceof XvfbMissingError) throw new Error(`${e.message}, or switch Display mode to \`headless\` or \`window\``);
        throw e;
      })
      .finally(() => {
        starting = null;
      });
    return starting;
  }

  return {
    async ensure(mode = "auto", preferred) {
      const resolved = resolveDisplayMode(mode, "xvfb");
      if (resolved === "headless") return { kind: "headless" };
      if (resolved === "window") {
        if (!hasDesktopDisplay(env())) {
          throw new Error(
            "display mode is `window` but no desktop display is available (DISPLAY and WAYLAND_DISPLAY are not set); run baton inside a desktop session, or switch Display mode to `xvfb` or `headless`",
          );
        }
        return { kind: "window" };
      }
      return ensureXvfb(preferred);
    },
  };
}
