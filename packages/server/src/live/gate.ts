/**
 * In front of the session, for a viewer who needs a claim: their WebSocket is open, but nothing of the browser is
 * sent and nothing is accepted until their page names a claim that holds a waiting run of this profile.
 */
import { ApiError, type ViewerMessage } from "@baton/shared";
import type { Watching } from "./hub.ts";
import type { Entry } from "./reach.ts";
import type { Viewer } from "./session.ts";

/** Who holds which run (see runs/service.ts). */
export type Claims = {
  /** The waiting run of this profile that this user holds by one of these claims. */
  find: (profile: string, claims: ReadonlySet<string>, user: string, only?: string) => Promise<{ run: string; claimId: string } | null>;
  /** Why the claim no longer holds its run, or null while it does. */
  lost: (run: string, claimId: string) => Promise<string | null>;
  /** Whether this user holds this run, waiting, right now. */
  heldBy: (run: string, user: string) => Promise<boolean>;
};

/** A viewer as they arrive: what they may see is settled when they join. */
export type NewViewer = Omit<Viewer, "reach" | "lost"> & { entry: Entry };

export const NO_CLAIM = "take control of a waiting run of this profile first";

export function claimGate({
  profile,
  user,
  run,
  viewer,
  claims,
  join,
  withinMs = 10_000,
  onError = () => {},
}: {
  profile: string;
  user: string;
  /** The one run they may ever see (a takeover link's session). */
  run?: string | undefined;
  viewer: Omit<NewViewer, "entry">;
  claims: Claims | undefined;
  join: (viewer: Viewer) => Promise<Watching>;
  withinMs?: number;
  onError?: (context: string, error: unknown) => void;
}): Watching {
  let joined: Watching | null = null;
  /** Messages pass one after another until handed on, so none overtakes one that waits for the join. */
  let turn: Promise<unknown> = Promise.resolve();
  let over = false;

  function end(reason: string): void {
    if (over) return;
    over = true;
    clearTimeout(timer);
    viewer.send({ type: "closed", reason });
    viewer.close(reason);
  }
  const timer = setTimeout(() => end(NO_CLAIM), withinMs);
  timer.unref?.();

  async function tryToJoin(named: ReadonlySet<string>): Promise<Watching | null> {
    const found = await claims?.find(profile, named, user, run);
    if (!claims || !found || over) return null;
    clearTimeout(timer);
    try {
      const watching = await join({
        ...viewer,
        claims: new Set(named),
        reach: { kind: "run", run: found.run, user, claim: found.claimId },
        lost: () => claims.lost(found.run, found.claimId),
      });
      if (!over) return watching;
      watching.leave();
    } catch (e) {
      // What the server's own failures say (file names, addresses) isn't for this viewer.
      if (!(e instanceof ApiError)) onError("starting a live view", e);
      end(e instanceof ApiError ? e.message : "couldn't start the live view");
    }
    return null;
  }

  return {
    async handle(m: ViewerMessage): Promise<void> {
      const passed = turn.then(async () => {
        if (over) return {};
        // Handed on, not waited for: the click that opens a page dialog ends only once the next message closes it.
        if (joined) return { done: joined.handle(m) };
        if (m.type === "claims") joined = await tryToJoin(new Set(m.claims));
        return {};
      });
      turn = passed.catch((e: unknown) => onError("checking a viewer's claim", e));
      await (await passed.catch(() => ({ done: undefined }))).done;
    },
    leave() {
      over = true;
      clearTimeout(timer);
      void turn.then(() => joined?.leave());
    },
  };
}
