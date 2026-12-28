import type { EventEmitter } from "node:events";

/** The part of a ChildProcess this needs, so tests can pass a plain EventEmitter. */
export type ExitingChild = Pick<EventEmitter, "once"> & { readonly connected: boolean };

/**
 * Calls `onExit` once, after the child exited and its IPC channel closed, so every message it sent has been handled.
 * Waits at most `graceMs` after the exit for the channel to close.
 */
export function onExitAfterMessages(child: ExitingChild, onExit: (code: number | null) => void, graceMs = 5_000): void {
  child.once("exit", (code: number | null) => {
    if (!child.connected) {
      onExit(code);
      return;
    }
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      onExit(code);
    };
    timer = setTimeout(finish, graceMs);
    child.once("disconnect", finish);
  });
}
