import type { Screen, SolvedCheck } from "@baton/sdk";
import type { Page } from "playwright-core";

/** A screen asked for a takeover: the reason, and the check that tells when it's solved. */
export type ScreenHandover = { screen: string; reason: string; until: SolvedCheck | null };

export type ScreenDeps = {
  log: (level: "info" | "warn", message: string) => void;
  /** Saves a picture of the tab under this file name in the run's folder; false when there's none. */
  picture: (name: string) => Promise<boolean>;
  /** The step must stop for a takeover. Called once; the handler then holds the step's action for good. */
  handover: (h: ScreenHandover) => void;
};

/** Pictures per screen and run: enough to see what it was, not so many that a popup that keeps coming fills the disk. */
const SHOTS_PER_SCREEN = 3;
/** How long a closed screen has to go away. */
const CLOSE_WITHIN_MS = 5_000;

const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th")}`;

/**
 * Watches the run's tab for the automation's screens. Playwright checks them before each action and assertion of
 * a step (click, fill, expect, waitFor…). `disarm()` makes them do nothing (after the steps end, so a failure
 * capture or the solved check sees the page as it is).
 */
export async function installScreens(page: Page, screens: Record<string, Screen>, deps: ScreenDeps) {
  let armed = true;
  let handedOver = false;
  const seen = new Map<string, number>();
  const never = new Promise<never>(() => {});

  const stopFor = (h: ScreenHandover) => {
    handedOver = true;
    deps.handover(h);
    // The action that ran into the screen never goes on: whatever it meant to click may be under the screen.
    return never;
  };

  for (const [name, screen] of Object.entries(screens)) {
    const found = screen.find(page);
    await page.addLocatorHandler(
      found,
      async (el) => {
        if (!armed || handedOver) return;
        if (screen.handover !== undefined) {
          deps.log("warn", `screen ${name}: ${screen.handover}`);
          return stopFor({ screen: name, reason: screen.handover, until: screen.until ?? null });
        }
        const count = (seen.get(name) ?? 0) + 1;
        seen.set(name, count);
        const shot = count <= SHOTS_PER_SCREEN ? `screen-${name}-${count}` : null;
        const saved = shot !== null && (await deps.picture(shot).catch(() => false));
        let problem: string | null = null;
        try {
          if (screen.close === "Escape") await page.keyboard.press("Escape");
          else await screen.close(el).click({ timeout: CLOSE_WITHIN_MS });
          await el.waitFor({ state: "hidden", timeout: CLOSE_WITHIN_MS });
        } catch (e) {
          problem = (e as Error).message.split("\n")[0] ?? "";
        }
        if (problem !== null) {
          deps.log("warn", `screen ${name} didn't close: ${problem}`);
          return stopFor({ screen: name, reason: `${name} didn't close`, until: null });
        }
        deps.log("info", `closed ${name}${count > 1 ? ` (${ordinal(count)} time)` : ""}${saved ? ` (${shot}.png)` : ""}`);
      },
      { noWaitAfter: true },
    );
  }
  return {
    disarm: () => {
      armed = false;
    },
  };
}
