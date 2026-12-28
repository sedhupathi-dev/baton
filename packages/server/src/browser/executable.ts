import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

/** Names tried on PATH, in order, when no executable is configured. Google Chrome first: it's the default. */
export const CHROME_CANDIDATES = ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser"] as const;

export type FindChromeOptions = {
  /** An explicitly configured path (setting or BATON_CHROME). Used as is when given. */
  configured?: string | undefined;
  path?: string | undefined;
  isExecutable?: (file: string) => boolean;
};

const defaultIsExecutable = (file: string) => {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * The Chrome/Chromium executable to launch. Baton never downloads browsers (those builds don't run on NixOS, and a
 * real Chrome is what we want), so it's either configured or found on PATH.
 */
export function findChrome({
  configured,
  path = process.env.PATH ?? "",
  isExecutable = defaultIsExecutable,
}: FindChromeOptions = {}): string {
  if (configured) {
    if (!isExecutable(configured)) throw new Error(`configured browser is not an executable file: ${configured}`);
    return configured;
  }
  const dirs = path.split(delimiter).filter(Boolean);
  for (const name of CHROME_CANDIDATES) {
    for (const dir of dirs) {
      const file = join(dir, name);
      if (isExecutable(file)) return file;
    }
  }
  throw new Error(
    `no browser found: install Google Chrome (https://www.google.com/chrome/) or Chromium (your distribution's package, e.g. \`sudo apt install chromium\` on Debian; Ubuntu only has a snap, so use Google Chrome there), or set the browser executable (tried ${CHROME_CANDIDATES.join(", ")} on PATH)`,
  );
}
