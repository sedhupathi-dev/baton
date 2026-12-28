/** Who is doing what is being done, carried along with the work so that services needn't pass it on. */
import { AsyncLocalStorage } from "node:async_hooks";

export type Actor = {
  /** The user's name; null for the machine's owner, a script and baton itself. */
  user: string | null;
  /** `web`, `cli`, `token:<name>`, `script` or `system`. */
  via: string;
  address: string | null;
};

export const SYSTEM: Actor = { user: null, via: "system", address: null };
/** What a run's script does on its own (reading a secret). */
export const SCRIPT: Actor = { user: null, via: "script", address: null };

const storage = new AsyncLocalStorage<Actor>();

/**
 * Runs `fn`, and everything it starts, as this actor's doing. Work that outlives a request but isn't the requester's
 * (the queue, what a run's process reports) has to say so with another call.
 */
export const asActor = <T>(actor: Actor, fn: () => T): T => storage.run(actor, fn);
export const currentActor = (): Actor => storage.getStore() ?? SYSTEM;
