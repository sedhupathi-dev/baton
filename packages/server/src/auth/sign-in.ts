import { ApiError } from "@baton/shared";
import type { AuditLog } from "../audit/log.ts";
import type { EventBus } from "../events/bus.ts";
import type { AcceptedSource } from "../http/request-source.ts";
import { type SignInLimits, WrongPassword } from "./limits.ts";
import { OWNER_NAME } from "./service.ts";

/** Names in events are cut to this: whatever was typed ends up there. */
const NAME_IN_EVENTS = 60;

/** Around every password check: the limits, and the events about it. */
export function signInGuard({
  limits,
  events,
  audit,
  knownUser,
}: {
  limits: SignInLimits;
  events: Pick<EventBus, "emit">;
  audit: Pick<AuditLog, "attempt">;
  /** The user's name as stored, if there is one of this name. */
  knownUser: (name: string) => Promise<string | undefined>;
}) {
  /**
   * A refused sign-in in the audit log. A name that is no user's is left out: a password typed into the name field
   * would end up there.
   */
  async function refused(source: AcceptedSource, name: string, device: string | undefined, why: string): Promise<void> {
    const user = await knownUser(name);
    await audit.attempt({
      action: "signin.failed",
      target: user ?? null,
      data: { why, ...(user === undefined ? { unknownUser: true } : {}), ...(device === undefined ? { changingPassword: true } : {}) },
      by: { user: null, address: source.kind === "socket" ? null : source.address },
    });
  }

  /** `device`: what gets signed in, for a sign-in; without it (changing a password) success isn't recorded. */
  return async <T>(
    source: AcceptedSource,
    { name = OWNER_NAME, device }: { name: string | undefined; device?: string },
    check: () => Promise<T>,
  ): Promise<T> => {
    const local = source.kind === "socket";
    const who = { address: local ? null : source.address, name, outside: source.kind === "outside" };
    const short = name.slice(0, NAME_IN_EVENTS);
    let result: T;
    try {
      result = await limits.run(who, check);
    } catch (e) {
      if (e instanceof WrongPassword) await refused(source, name, device, "wrong password");
      else if (e instanceof ApiError && e.code === "forbidden") await refused(source, name, device, "not allowed");
      if (e instanceof WrongPassword && (local || limits.shouldReport(source.address)))
        await events.emit("login.failed", short, { name: short, address: source.address });
      throw e;
    }
    if (device !== undefined) await events.emit("login.ok", short, { name: short, device, address: source.address });
    return result;
  };
}
export type SignInGuard = ReturnType<typeof signInGuard>;
