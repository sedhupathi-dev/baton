import type { BrowserContext } from "playwright-core";

export const DIRECT_REQUEST_REFUSED =
  "this profile has a proxy, and page.request, context.request and route.fetch() send from the script's own process, " +
  "past it. Make the request from the page instead, e.g. with page.evaluate(() => fetch(…)).";

/**
 * Playwright's request API doesn't go through the browser, so nothing set on the browser applies to it. On a proxied
 * profile it's switched off for the whole process. Every such request, `route.fetch()` too, goes through one method
 * of the class, which isn't part of Playwright's API: throws when it isn't there, so nothing runs unguarded.
 */
export function refuseDirectRequests(context: BrowserContext): void {
  const api = Object.getPrototypeOf(context.request) as { _innerFetch?: unknown };
  if (typeof api._innerFetch !== "function") throw new Error("this version of Playwright can't be kept from going past the proxy");
  api._innerFetch = async () => {
    throw new Error(DIRECT_REQUEST_REFUSED);
  };
}
