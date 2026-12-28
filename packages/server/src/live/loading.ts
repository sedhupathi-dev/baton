import type { LiveMessage } from "@baton/shared";
import type { Protocol } from "devtools-protocol";

/** What the address bar needs to know about the page shown, besides its address. */
export type PageLoad = Omit<Extract<LiveMessage, { type: "page" }>, "type">;

export const AT_REST: PageLoad = { loading: false, goingTo: null, failed: false };

/** Moves within the page (a #fragment, the site's own history) load nothing. */
const WITHIN_PAGE: ReadonlySet<Protocol.Page.FrameStartedNavigatingEvent["navigationType"]> = new Set([
  "sameDocument",
  "historySameDocument",
]);

/** A navigation of the main frame began. The page shown is still the old one. */
export function started(page: PageLoad, e: Pick<Protocol.Page.FrameStartedNavigatingEvent, "url" | "navigationType">): PageLoad {
  return WITHIN_PAGE.has(e.navigationType) ? page : { ...page, loading: true, goingTo: e.url };
}

/** The new page took the old one's place; the rest of it (pictures, frames) may still be loading. */
export function arrived(page: PageLoad, frame: Pick<Protocol.Page.Frame, "unreachableUrl">): PageLoad {
  return { ...page, goingTo: null, failed: frame.unreachableUrl !== undefined };
}

/** Everything has loaded, or it was stopped, failed, or turned out to be a download: the page shown is what there is. */
export function settled(page: PageLoad): PageLoad {
  return { ...page, loading: false, goingTo: null };
}

/** The address of a page that arrived. For the browser's own error page that's the one that couldn't be reached. */
export const addressOf = (frame: Pick<Protocol.Page.Frame, "url" | "urlFragment" | "unreachableUrl">): string =>
  frame.unreachableUrl ?? `${frame.url}${frame.urlFragment ?? ""}`;
