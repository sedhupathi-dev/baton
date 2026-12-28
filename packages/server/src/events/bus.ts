import type { Event } from "@baton/shared";
import type { Clock } from "../clock.ts";
import type { Repos } from "../store/repos/index.ts";

/** Every kind of event the server records. Hooks subscribe to these. */
export type EventType =
  | "group.created"
  | "group.deleted"
  | "profile.created"
  | "profile.changed"
  | "profile.deleted"
  | "profile.restored"
  | "trash.purged"
  | "settings.changed"
  | "token.created"
  | "token.revoked"
  | "login.ok"
  | "login.failed"
  | "secret.set"
  | "secret.deleted"
  | "secret.used"
  | "licence.set"
  | "licence.removed"
  | "browser.opened"
  | "browser.closed"
  | "browser.gone"
  | "browser.launch_failed"
  | "browser.reattached"
  | "browser.orphan_killed"
  | "automation.added"
  | "automation.reloaded"
  | "automation.removed"
  | "run.queued"
  | "run.started"
  | "run.step"
  | "run.needs_takeover"
  | "run.done"
  | "run.failed"
  | "run.stopped"
  | "run.claimed"
  | "run.control_requested"
  | "run.released"
  | "run.resumed"
  | "run.parked"
  | "run.resting"
  | "run.woke";

export type EventBus = {
  emit: (type: EventType, subject: string | null, data?: Record<string, unknown>) => Promise<Event>;
  subscribe: (listener: (event: Event) => void) => () => void;
};

/** Records each event and tells listeners. A failing listener never breaks the code that emitted. */
export function eventBus(repos: Pick<Repos, "events">, clock: Clock, onListenerError: (e: unknown) => void = () => {}): EventBus {
  const listeners = new Set<(event: Event) => void>();
  return {
    async emit(type, subject, data = {}) {
      const event = await repos.events.add({ at: clock.now().toISOString(), type, subject, data });
      for (const l of listeners) {
        try {
          l(event);
        } catch (e) {
          onListenerError(e);
        }
      }
      return event;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
