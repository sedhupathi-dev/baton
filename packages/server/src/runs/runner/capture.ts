import type { RunError } from "@baton/shared";
import type { Page } from "playwright-core";
import { type Cover, takePicture } from "./screenshot.ts";

export type SaveFile = (name: string, data: Uint8Array) => Promise<void>;

/** A thrown error as stored with the run. */
export function runError(error: Error | null, reason: string, step: string | null, url: string | null): RunError {
  return { message: error?.message ?? reason, step, url, stack: error?.stack ?? null };
}

const CAPTURE_TIMEOUT_MS = 10_000;

/** Saves a covered picture of the tab. Without one the run goes on: the log says why. True when it was saved. */
export async function savePicture(page: Page, name: string, cover: Cover, save: SaveFile, warn: (message: string) => void) {
  try {
    await save(name, (await takePicture(page, cover)).data);
    return true;
  } catch (e) {
    warn(`no picture ${name}: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/**
 * What baton keeps when a step goes wrong: a screenshot of the tab, the page as an accessibility tree, and
 * failure.json. Each part is best effort: a page that's gone still leaves failure.json.
 */
export async function captureFailure(
  page: Page | null,
  step: string | null,
  reason: string,
  error: Error | null,
  save: SaveFile,
  cover: Cover,
  warn: (message: string) => void,
) {
  const stem = `failed-${step ?? "run"}`;
  let url: string | null = null;
  let title: string | null = null;
  if (page && !page.isClosed()) {
    url = page.url();
    title = await page.title().catch(() => null);
    await savePicture(page, `${stem}.png`, cover, save, warn);
    const aria = await page
      .locator("body")
      .ariaSnapshot({ timeout: CAPTURE_TIMEOUT_MS })
      .catch(() => null);
    if (aria !== null) await save(`${stem}.aria.txt`, new TextEncoder().encode(`${aria}\n`));
  }
  const failure = {
    at: new Date().toISOString(),
    step,
    reason,
    url,
    title,
    error: error ? { message: error.message, stack: error.stack ?? null } : null,
  };
  await save("failure.json", new TextEncoder().encode(`${JSON.stringify(failure, null, 2)}\n`));
  return runError(error, reason, step, url);
}

/** At a hold after the last item: a screenshot of where the run ended (`end.png`), best effort. Nothing failed. */
export async function captureEnd(page: Page, save: SaveFile, cover: Cover, warn: (message: string) => void): Promise<void> {
  if (page.isClosed()) return;
  await savePicture(page, "end.png", cover, save, warn);
}
