import type { BrowserContext, Page } from "playwright-core";

/** The CDP target id of a tab: how the server and later processes find the same tab again. */
export async function targetIdOf(context: BrowserContext, page: Page): Promise<string> {
  const cdp = await context.newCDPSession(page);
  try {
    return (await cdp.send("Target.getTargetInfo")).targetInfo.targetId;
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/** The open tab with this target id, or null when it's gone. */
export async function findTab(context: BrowserContext, targetId: string): Promise<Page | null> {
  for (const p of context.pages()) {
    if ((await targetIdOf(context, p).catch(() => null)) === targetId) return p;
  }
  return null;
}
